'use strict';

// The AGENT ESCALATION — one incident in, at most one debugger
// session out, with the off switch, the rate caps and the WHERE.
//
// FAKE EFFECTS ONLY (test hygiene rule in AGENTS.md). The door is the REAL lib/oneoff/spawn.js — the
// pass-through it grew is what these tests exercise — but every effect it calls is a fake and the
// ledger is `null`, so no session, worktree, branch or database is ever created. The one file the
// local ledger writes is under an mkdtemp directory, removed in the test's own `finally`.
//
// The pick parity with Memda's delegate fold lives in self-restart-agent-parity.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createSelfRestartAgent, createLocalAgentLedger, createAgentNotifier,
  launchedSummary, endedSummary, FAMILY, WORK_KIND, AGENT, SUPPRESS_REASONS,
} = require('../lib/self-restart-agent');
const { spawnOneOff } = require('../lib/oneoff/spawn');
const { briefFor, HARD_LIMITS_TEXT, DRY_RUN_TEXT, HUB_READONLY_TEXT } = require('../lib/self-restart-agent-brief');
const { debuggerNames } = require('../lib/self-restart-agent-effects');
// The debugger's model is the queue policy model — read it from its ONE owner, never re-typed.
const { nativeModel } = require('../lib/queue-session-policy');
const { classifyName } = require('../lib/oneoff/families');
const { createJudgingRuntime } = require('../lib/self-restart-judging');
const policy = require('../lib/self-restart-policy');

// Reach cut (tools/test-reach-lint.js hubFilesOver25Pct): this file must stay a
// LIGHT reader. It does NOT require lib/hub-bridge-self-restart-op.js — that module's lazy defaults
// reach packages/ctm/db.js and so lib/regex-scan-bound.js, which sits exactly at the 25 % hub
// boundary. The three pool-ledger tests that needed the REAL ops instance (and so
// that require) live in tests/self-restart-peer.test.js, which already loads that module — so the
// reach is counted once, not twice (same remedy as tests/phone-pairing-hub.test.js).

const T0 = Date.parse('2026-11-23T00:00:00Z');
const KEY = 'testbox:fd_exhausted';
/** The queue policy model the debugger resolves to — no delegate preference. */
const POLICY_MODEL = nativeModel('claude');
/** One watchdog tick, in ms (lib/self-restart-policy.js DEFAULTS.PROBE_INTERVAL_MS). */
const TICK_MS = policy.DEFAULTS.PROBE_INTERVAL_MS;

/** The incident record the judging runtime's sink hands in. */
function incident(over = {}) {
  return {
    id: 'inc-1',
    key: KEY,
    trigger: 'escalate:budget_exhausted',
    cause: 'fd_exhausted',
    openedAt: T0,
    evidenceId: 'ev-1',
    local: true,
    synthetic: false,
    ...over,
  };
}

/** The door's effects — fakes, so the real spawnOneOff never touches a session, git tree or branch. */
function fakeEffects(over = {}) {
  const calls = [];
  const effects = {
    prepareWorkspace: async (args) => {
      calls.push({ call: 'prepareWorkspace', args });
      const names = debuggerNames({ key: args.key, attempt: args.attempt });
      return { cwd: `/wt/${names.worktreeName}`, branch: args.branchName || names.branchName };
    },
    resolvePick: async () => {
      calls.push({ call: 'resolvePick' });
      // The DEBUGGER is an automatic queue root, so its pick is the queue
      // policy model — never the owner's stored delegate preference (mirrors the real effects module).
      return { agent: AGENT, lane: 'native', model: POLICY_MODEL, routeId: '', source: 'queue_policy', argv: ['--model', POLICY_MODEL] };
    },
    createSession: async (args) => {
      calls.push({ call: 'createSession', args });
      return { sessionId: 'sess-debug-1', lane: args.pick && args.pick.lane, model: args.model };
    },
    ...over,
  };
  return { effects, calls };
}

/** A hub stub whose pool ledger grants the first `poolCap` launches and refuses the rest. */
function hubStub({ poolCap = 3 } = {}) {
  const keys = new Set();
  let total = 0;
  return {
    calls: [],
    ask(key) {
      this.calls.push(key);
      if (keys.has(key)) return { verdict: 'per_key' };
      if (total >= poolCap) return { verdict: 'pool_cap' };
      keys.add(key);
      total += 1;
      return { verdict: 'granted' };
    },
  };
}

function makeAgent(opts = {}) {
  const clock = { at: T0 };
  const spawns = [];
  const notices = [];
  const reported = [];
  const { effects, calls } = fakeEffects(opts.effects);
  const spawn = opts.spawnOneOff || (async (spec, deps) => {
    spawns.push({ spec, deps });
    return spawnOneOff(spec, deps);
  });
  const agent = createSelfRestartAgent({
    spawnOneOff: spawn,
    briefFor: opts.briefFor || briefFor,
    ledger: null,
    effects,
    localLedger: opts.localLedger,
    dataDir: opts.dataDir,
    askAgentLease: opts.askAgentLease ? async (args) => opts.askAgentLease(args) : undefined,
    poolLease: opts.poolLease || undefined,
    reportIncident: opts.reportIncident ? async (args) => { reported.push(args); return opts.reportIncident(args); } : undefined,
    flags: opts.flags,
    notifier: {
      launched: async (row) => notices.push({ event: 'launched', row }),
      ended: async (row) => notices.push({ event: 'ended', row }),
    },
    machine: {
      id: 'inst-1', name: 'testbox', role: 'primary', roleClass: 'box',
      platform: 'linux', node: process.version, build: 'abc1234', supervisor: 'launchd',
    },
    repoRoot: '/repo',
    baseRef: 'main',
    readEvidence: opts.readEvidence || (async () => ({ fd: { count: 12, limit: 256, pct: 0.05 } })),
    readState: opts.readState || (async () => ({ outcomes: [], restarts: [] })),
    landingJobFor: opts.landingJobFor,
    now: () => clock.at,
    log: () => {},
  });
  return { agent, spawns, notices, reported, calls, clock };
}

test('the caps are 1 per key per 24 h, 3 pool-wide, 1 local with no hub', () => {
  assert.equal(policy.DEFAULTS.AGENT_PER_KEY_MS, 24 * 3_600_000);
  assert.equal(policy.DEFAULTS.AGENT_POOL_DAILY_CAP, 3);
  assert.equal(policy.DEFAULTS.AGENT_LOCAL_DAILY_CAP, 1);
  assert.deepStrictEqual(SUPPRESS_REASONS, ['per_key', 'pool_cap', 'flag_off', 'unreachable', 'unavailable', 'report_failed']);
});

test('one incident opens exactly one LOCAL debugger session through the door', async () => {
  const h = makeAgent();
  const row = await h.agent.onIncident(incident());

  assert.equal(h.spawns.length, 1, 'exactly one session is opened');
  const spec = h.spawns[0].spec;
  assert.equal(spec.family, FAMILY);
  assert.equal(spec.workKind, WORK_KIND);
  assert.deepStrictEqual(spec.workKeys, [KEY]);
  assert.equal(spec.key, KEY, 'the naming effect reads the work item');
  assert.equal(spec.attempt, 1, 'the first attempt is a1');
  assert.equal(spec.agent, AGENT);
  assert.equal(spec.label, `self-restart:${KEY}`);
  assert.equal(spec.title, 'self-restart debugger: testbox fd_exhausted');
  assert.equal(spec.ownerInstanceId, 'inst-1');

  assert.equal(row.where, 'local');
  assert.equal(row.outcome, 'running');
  assert.equal(row.sessionId, 'sess-debug-1');
  assert.match(row.branch, /^fix\/self-restart-[0-9a-f]{16}-a1$/);

  // The door really ran its effects in order on the fakes.
  assert.deepStrictEqual(h.calls.map((entry) => entry.call), ['prepareWorkspace', 'resolvePick', 'createSession']);
  assert.equal(h.calls[0].args.key, KEY, 'the door passes the work item to the workspace effect');
  assert.equal(h.calls[2].args.pick.model, POLICY_MODEL, 'the resolved pick travels with the create');
});

test('a second trigger on the same key within 24 h is agent_suppressed: per_key', async () => {
  const h = makeAgent();
  await h.agent.onIncident(incident({ id: 'inc-1' }));
  h.clock.at = T0 + 3_600_000;
  const second = await h.agent.onIncident(incident({ id: 'inc-2' }));

  assert.equal(second.reason, 'per_key');
  assert.equal(second.where, 'local');
  assert.equal(h.spawns.length, 1, 'no second session');

  const snap = h.agent.snapshot();
  assert.equal(snap.agent.launchCount, 1);
  assert.equal(snap.agent.suppressedCount, 1);
  assert.deepStrictEqual(snap.agent.suppressed.at(-1), {
    at: T0 + 3_600_000, incidentId: 'inc-2', key: KEY, trigger: 'escalate:budget_exhausted', reason: 'per_key', where: 'local',
  });
});

test('the same incident record never launches twice', async () => {
  const h = makeAgent();
  await h.agent.onIncident(incident({ id: 'inc-1' }));
  const again = await h.agent.onIncident(incident({ id: 'inc-1' }));
  assert.equal(again, null);
  assert.equal(h.spawns.length, 1);
  assert.equal(h.agent.snapshot().agent.launchCount, 1);
});

test('one incident id, hub-route then local-route, launches exactly ONE local session', async () => {
  const h = makeAgent(); // no reportIncident → hub-less, exactly the dev run's shape
  // First arrival: `local:false` on a hub-less box → `unreachable`, nothing launches, no hub row.
  const hubRoute = await h.agent.onIncident(incident({ id: 'inc-1', local: false }));
  assert.equal(hubRoute.reason, 'unreachable');
  assert.equal(hubRoute.where, 'none');
  assert.equal(h.spawns.length, 0, 'a hub-less box launches nothing on the hub route');

  // Second arrival, SAME id, now `local:true` (the judging runtime's deferred local hand-over): the
  // dedup is keyed on the ROUTE as well as the id, so this is not dropped — exactly one local launch.
  const localRoute = await h.agent.onIncident(incident({ id: 'inc-1', local: true }));
  assert.equal(localRoute.where, 'local');
  assert.equal(localRoute.sessionId, 'sess-debug-1');
  assert.equal(h.spawns.length, 1, 'exactly one local launch for the record');

  // A THIRD emit of the same id on the SAME route is deduped (never a second session for one record).
  assert.equal(await h.agent.onIncident(incident({ id: 'inc-1', local: true })), null);
  assert.equal(h.spawns.length, 1, 'no second session for the same id+route');

  // A DIFFERENT incident on the same key inside 24 h is the PER-KEY cap (local ledger), not a
  // relaunch: the cap governs, independently of the incident record.
  const other = await h.agent.onIncident(incident({ id: 'inc-2', local: true }));
  assert.equal(other.reason, 'per_key', 'the 24 h per-key cap refuses the second incident on the key');
  assert.equal(other.where, 'local');
  assert.equal(h.spawns.length, 1);
  assert.equal(h.agent.snapshot().agent.lastIncident.local, true, 'the diagnostics show the flipped local');
});

test('the hub pool cap refuses the 4th launch in 24 h with pool_cap', async () => {
  const hub = hubStub({ poolCap: 3 });
  const h = makeAgent({ askAgentLease: (args) => hub.ask(args.key) });
  const rows = [];
  for (let i = 0; i < 4; i += 1) rows.push(await h.agent.onIncident(incident({ id: `inc-${i}`, key: `k-${i}` })));

  assert.equal(h.spawns.length, 3, 'three pool launches are granted');
  assert.equal(rows[3].reason, 'pool_cap');
  assert.equal(rows[3].where, 'hub', 'the refusal is the hub ledger\'s');
  assert.equal(h.agent.snapshot().agent.launchCount, 3);
  assert.equal(h.agent.snapshot().hub, true);
});

test('with no hub, the 2nd local launch in 24 h is refused (pool_cap, local)', async () => {
  const h = makeAgent();
  const first = await h.agent.onIncident(incident({ id: 'inc-1', key: 'k-1' }));
  const second = await h.agent.onIncident(incident({ id: 'inc-2', key: 'k-2' }));

  assert.equal(first.where, 'local');
  assert.equal(second.reason, 'pool_cap');
  assert.equal(second.where, 'local');
  assert.equal(h.spawns.length, 1, 'only one local launch in the 24 h window');
  assert.equal(h.agent.snapshot().hub, false);
});

test('a hub that answers local_fallback reads the same local cap', async () => {
  const h = makeAgent({ askAgentLease: () => ({ verdict: 'local_fallback' }) });
  await h.agent.onIncident(incident({ id: 'inc-1', key: 'k-1' }));
  const second = await h.agent.onIncident(incident({ id: 'inc-2', key: 'k-2' }));
  assert.equal(second.reason, 'pool_cap');
  assert.equal(h.spawns.length, 1);
});

test('an unhealthy machine hands the incident to the hub and launches nothing locally', async () => {
  const h = makeAgent({ reportIncident: () => ({ acked: true, hubInstanceId: 'hub-1' }) });
  const row = await h.agent.onIncident(incident({ id: 'inc-hub', local: false, evidenceId: 'ev-9' }));

  assert.equal(row.where, 'hub');
  assert.equal(row.outcome, 'reported');
  assert.equal(row.acked, true);
  assert.equal(h.spawns.length, 0, 'the local door is never used');
  assert.equal(h.calls.length, 0, 'no pick, no worktree, no create is even resolved');
  assert.deepStrictEqual(h.reported, [{
    id: 'inc-hub', key: KEY, trigger: 'escalate:budget_exhausted', cause: 'fd_exhausted',
    openedAt: T0, evidenceId: 'ev-9', synthetic: false,
  }]);
});

test('an unhealthy machine with no hub launches nothing — unreachable is not a fault', async () => {
  const h = makeAgent();
  const row = await h.agent.onIncident(incident({ id: 'inc-unreachable', local: false }));

  assert.equal(row.reason, 'unreachable');
  assert.equal(row.where, 'none');
  assert.equal(h.spawns.length, 0);
  assert.equal(h.agent.snapshot().agent.launchCount, 0);
});

test('a hub hand-off that throws is report_failed, never a launch', async () => {
  const h = makeAgent({ reportIncident: () => { throw new Error('hub down'); } });
  const row = await h.agent.onIncident(incident({ id: 'inc-fail', local: false }));
  assert.equal(row.reason, 'report_failed');
  assert.equal(row.where, 'hub');
  assert.equal(h.spawns.length, 0);
});

test('the diagnostics agent.launches[] row carries the rate-cap fields and joins landingJobId', async () => {
  const h = makeAgent({
    landingJobFor: async (branch) => (branch.startsWith('fix/self-restart-') ? { id: 'job-77' } : null),
  });
  await h.agent.onIncident(incident());

  const row = h.agent.snapshot().agent.launches[0];
  assert.equal(row.incidentId, 'inc-1');
  assert.equal(row.key, KEY);
  assert.equal(row.trigger, 'escalate:budget_exhausted');
  assert.equal(row.where, 'local');
  assert.equal(row.sessionId, 'sess-debug-1');
  assert.equal(row.model, POLICY_MODEL);
  assert.equal(row.routeId, '');
  assert.equal(row.pickSource, 'queue_policy');
  assert.match(row.branch, /^fix\/self-restart-[0-9a-f]{16}-a1$/);
  assert.equal(row.landingJobId, 'job-77', 'the join key is the branch');
  assert.equal(row.endedAt, null);
  assert.equal(row.outcome, 'running');
});

test('CTM_SELF_RESTART_AGENT=0 suppresses with flag_off while the incident still records', async () => {
  const envFlags = require('../lib/env-flags');
  const saved = process.env.CTM_SELF_RESTART_AGENT;
  process.env.CTM_SELF_RESTART_AGENT = '0';
  try {
    const h = makeAgent({ flags: { agentEnabled: () => envFlags.selfRestartAgentEnabled() } });
    const row = await h.agent.onIncident(incident({ id: 'inc-off' }));

    assert.equal(row.reason, 'flag_off');
    assert.equal(row.where, 'none');
    assert.equal(h.spawns.length, 0, 'the off switch stops ONLY the launch');
    const snap = h.agent.snapshot();
    assert.equal(snap.enabled, false);
    assert.equal(snap.agent.launchCount, 0);
    assert.equal(snap.agent.lastIncident.key, KEY, 'the incident itself was still seen');
  } finally {
    if (saved === undefined) delete process.env.CTM_SELF_RESTART_AGENT;
    else process.env.CTM_SELF_RESTART_AGENT = saved;
  }
});

test('a launch with no door or no brief is a named `unavailable` suppression, never a throw', async () => {
  const noDoor = createSelfRestartAgent({ briefFor, effects: fakeEffects().effects, now: () => T0 });
  const noBrief = createSelfRestartAgent({ spawnOneOff: async () => ({ ctmSessionId: 's' }), effects: fakeEffects().effects, now: () => T0 });
  assert.equal((await noDoor.onIncident(incident({ id: 'a' }))).reason, 'unavailable');
  assert.equal((await noBrief.onIncident(incident({ id: 'b' }))).reason, 'unavailable');
});

test('the brief reaches the door with the evidence JSON, the machine block, the doc path and the verbatim hard limits', async () => {
  const evidence = { evidenceId: 'ev-1', fd: { count: 250, limit: 256, pct: 0.98 } };
  const h = makeAgent({ readEvidence: async () => evidence });
  await h.agent.onIncident(incident());

  const brief = h.spawns[0].spec.brief;
  assert.ok(brief.includes(JSON.stringify(evidence, null, 2)), 'the evidence JSON is inline');
  assert.ok(brief.includes('name: testbox'));
  assert.ok(brief.includes('supervisor: launchd'));
  assert.ok(!brief.includes('## Design doc'), 'no design doc is named unless the caller passes docPath');
  assert.ok(brief.includes(HARD_LIMITS_TEXT), 'the hard limits are verbatim');
  assert.ok(brief.includes('memda_landing_submit'), 'the only landing door is named');
  assert.ok(brief.includes('## Report'));
  assert.ok(!brief.includes(DRY_RUN_TEXT), 'a live incident is never a dry run');
});

test('a synthetic incident gets the dry-run brief and the incident carries the flag', async () => {
  const h = makeAgent();
  const row = await h.agent.onIncident(incident({ id: 'inc-syn', synthetic: true }));

  assert.equal(row.where, 'local');
  const brief = h.spawns[0].spec.brief;
  assert.ok(brief.includes(DRY_RUN_TEXT));
  assert.match(brief, /DRY RUN — write a report confirming you received the evidence; change nothing\./);
  assert.match(brief, /synthetic: yes \(dev fault seam\)/);
});

test('a launch and its end each raise exactly one owner notice', async () => {
  const h = makeAgent();
  const row = await h.agent.onIncident(incident());

  assert.equal(h.notices.length, 1);
  assert.equal(h.notices[0].event, 'launched');
  assert.match(launchedSummary(row), new RegExp(`^Self-restart debugger launched \\(local\\) for testbox:fd_exhausted — trigger escalate:budget_exhausted, model ${POLICY_MODEL}, branch fix/self-restart-`));

  const ended = await h.agent.noteEnded({ incidentId: row.incidentId, outcome: 'landed' });
  assert.equal(ended.outcome, 'landed');
  assert.equal(ended.endedAt, T0);
  assert.equal(h.notices.length, 2);
  assert.equal(h.notices[1].event, 'ended');
  assert.match(endedSummary(ended), /ended: landed$/);

  assert.equal(await h.agent.noteEnded({ incidentId: 'nope' }), null, 'an unknown incident is not a notice');
  assert.equal(h.notices.length, 2);
});

test('the notifier pushes one code-red notice and one desktop notice, and a failed push never blocks', async () => {
  const pushes = [];
  const desktops = [];
  const warnings = [];
  const notifier = createAgentNotifier({
    notifyCodeRed: (notice) => { pushes.push(notice); return Promise.reject(new Error('endpoint down')); },
    notifyDesktop: (title, summary) => desktops.push({ title, summary }),
    log: { warn: (message) => warnings.push(message) },
  });

  await notifier.launched({ incidentId: 'inc-1', key: 'k', where: 'local', trigger: 'escalate', model: 'm', branch: 'b' });
  assert.equal(pushes[0].id, 'self-restart-agent:inc-1');
  assert.equal(desktops.length, 1, 'the desktop notice is delivered regardless of the push');
  assert.equal(desktops[0].title, 'CTM self-restart: debugger launched');

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /push failed: endpoint down/);

  await notifier.ended({ incidentId: 'inc-1', key: 'k', where: 'local', outcome: 'landed' });
  assert.equal(pushes[1].id, 'self-restart-agent-done:inc-1');
  assert.equal(desktops[1].title, 'CTM self-restart: debugger ended');
});

test('the local ledger survives a process restart and prunes at 24 h', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-self-restart-agent-'));
  try {
    // The ledger prunes on load against its clock; pin it to the fixture's T0 so the test does not
    // start failing once the wall clock passes T0 + 24 h.
    const clock = () => T0;
    const first = createLocalAgentLedger({ dataDir: dir, now: clock });
    assert.equal(first.path, path.join(dir, 'self-restart', 'agent-ledger.json'));
    await first.record({ key: 'k-1' }, T0);

    const second = createLocalAgentLedger({ dataDir: dir, now: clock });
    assert.deepStrictEqual(await second.recent(T0 + 3_600_000), [{ at: T0, key: 'k-1' }]);
    assert.deepStrictEqual(await second.recent(T0 + 25 * 3_600_000), [], 'a row older than 24 h no longer caps');
    assert.ok(fs.existsSync(first.path));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a spawn failure is a suppression and does not spend the attempt, so the next incident may launch', async () => {
  let calls = 0;
  const h = makeAgent({
    spawnOneOff: async () => {
      calls += 1;
      if (calls === 1) {
        const error = new Error('no worktree');
        error.code = 'workspace_failed';
        throw error;
      }
      return {
        id: 'oo_1', ctmSessionId: 'sess-2', worktreePath: '/wt/x',
        branch: 'fix/self-restart-0123456789abcdef-a1',
        pick: { model: POLICY_MODEL, routeId: '', source: 'queue_policy' },
      };
    },
  });

  const first = await h.agent.onIncident(incident({ id: 'inc-1' }));
  assert.equal(first.reason, 'unavailable');
  assert.equal(first.where, 'local');
  assert.equal(h.agent.snapshot().agent.launchCount, 0);

  const second = await h.agent.onIncident(incident({ id: 'inc-2' }));
  assert.equal(second.where, 'local');
  assert.equal(second.sessionId, 'sess-2');
  assert.equal(h.agent.snapshot().agent.launchCount, 1, 'the failed attempt was not counted');
});

test('the diagnostics snapshot stays under 4 KiB however long the launcher runs', async () => {
  const hub = hubStub({ poolCap: 1000 });
  const h = makeAgent({ askAgentLease: (args) => hub.ask(args.key) });
  for (let i = 0; i < 40; i += 1) {
    await h.agent.onIncident(incident({ id: `inc-${i}`, key: `k-${i}`, cause: `cause_${i}` }));
  }
  const snap = h.agent.snapshot();
  assert.ok(Buffer.byteLength(JSON.stringify(snap), 'utf8') <= 4096, 'the snapshot is bounded');
  assert.equal(snap.agent.launchCount, 40, 'the true count is kept');
  assert.ok(snap.agent.launches.length <= 10);
});

test('the debugger branch and worktree names classify as the self_restart_debugger family', () => {
  const names = debuggerNames({ key: KEY, attempt: 2 });
  assert.match(names.branchName, /^fix\/self-restart-[0-9a-f]{16}-a2$/);
  assert.equal(names.worktreeName, names.branchName.replace('fix/', 'fix-'));
  assert.deepStrictEqual(classifyName(names.branchName), {
    spawnFamily: true, flavor: 'self_restart_debugger', workKind: WORK_KIND, workKey: names.hash16,
  });
  assert.deepStrictEqual(classifyName(names.worktreeName), {
    spawnFamily: true, flavor: 'self_restart_debugger', workKind: WORK_KIND, workKey: names.hash16,
  });
});

// ---------------------------------------------------------------------------------------------
// The hub-side hook-up and the incident lifecycle across the two layers
// ---------------------------------------------------------------------------------------------

test('hub side: a fake ops object\'s onIncident hook launches on the hub and names the source machine', async () => {
  const h = makeAgent();
  // The fake of the ops instance (lib/hub-bridge-self-restart-op.js): init/13.js touches only
  // `setOnIncident`. The expression below is copied from server/init/13.js verbatim, so this test
  // pins the CONTRACT the wiring has to hold: re-label local, carry the source machine id.
  const ops = { hook: null, setOnIncident(fn) { this.hook = fn; } };
  ops.setOnIncident((incident, { machineId } = {}) => h.agent.onIncident({
    ...incident, local: true, sourceMachineId: machineId, where: 'hub',
  }));

  const row = await ops.hook(
    incident({ id: 'box-7:k-1:900', key: 'box-7:k-1', local: false }),
    { machineId: 'box-7' },
  );

  assert.equal(row.where, 'local', 'the HUB spawns from its own checkout');
  assert.equal(row.outcome, 'running');
  assert.equal(h.spawns.length, 1, 'exactly one session on the hub');
  const brief = h.spawns[0].spec.brief;
  assert.ok(brief.includes('sourceMachine: box-7'), 'the brief names the machine the fault is on');
  assert.ok(brief.includes(HUB_READONLY_TEXT));
  assert.ok(brief.includes('never ssh to a pool member; read it with hub_machine_state / hub_exec read-only'),
    'the read-only sentence is verbatim');
});

test('hub side: the brief of a LOCAL incident carries no hub section', async () => {
  const h = makeAgent();
  await h.agent.onIncident(incident());
  const brief = h.spawns[0].spec.brief;
  assert.ok(!brief.includes('Source machine (hub hand-off)'), 'a local launch is not a hub hand-off');
  assert.ok(!brief.includes(HUB_READONLY_TEXT));
});

test('hub side: server/init/13.js installs the guarded ops hook (source pin)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'init', '13.js'), 'utf8');
  assert.match(src, /typeof S\._selfRestartOps === 'object'/, 'the hook-up is guarded on the ops instance');
  assert.match(src, /S\._selfRestartOps\.setOnIncident\(/, 'the ops instance gets the hook');
  assert.match(src, /\.\.\.incident, local: true, sourceMachineId: machineId, where: 'hub',/,
    'the incident is re-labelled local with its source machine id');
  assert.match(src, /S\._selfRestartAgent\.onIncident\(/, 'the hub launches through the same agent');
});

test('reopen: after a close the same cause opens a NEW incident, and per_key still refuses a relaunch', async () => {
  const h = makeAgent();
  const holder = { set() {}, meta: () => ({ machineId: 'testbox', synthetic: false }), emit() {} };
  const state = policy.initialState(T0);
  const runtime = createJudgingRuntime({
    getState: () => state,
    persist: async () => {},
    journal: () => {},
    log: () => {},
    now: () => h.clock.at,
    incident: holder,
    fdPct: () => 0.1,
    supervisorPresent: () => true,
  });

  // The machine is healthy, so the incident is local and the agent launches it.
  for (let i = 0; i < policy.DEFAULTS.JUDGE_HEALTHY_TICKS; i += 1) {
    runtime.noteTick({ kind: 'healthy', cause: null, reason: null }, T0 - 100 + i);
  }
  const first = await runtime.noteAction({ type: 'escalate', cause: 'fd_exhausted', reason: 'budget_exhausted' }, T0);
  const launched = await h.agent.onIncident(first);
  assert.equal(launched.where, 'local');
  assert.equal(h.spawns.length, 1);

  // The cause clears: the incident closes only once RECUR_WINDOW_MS (6 h, DEFAULTS) has passed
  // since the incident's LAST same-cause fault (`lastFaultAt`, T0 here) AND the last
  // JUDGE_HEALTHY_TICKS judged ticks are healthy — so record the healthy window out to
  // `lastFaultAt + RECUR_WINDOW_MS` and tick the incident there (the 24 h expiry is unchanged).
  const closeAt = T0 + policy.DEFAULTS.RECUR_WINDOW_MS;
  const reopenAt = closeAt + TICK_MS;
  for (let i = 1; i <= policy.DEFAULTS.JUDGE_HEALTHY_TICKS; i += 1) {
    runtime.noteTick({ kind: 'healthy', cause: null, reason: null }, closeAt - (policy.DEFAULTS.JUDGE_HEALTHY_TICKS - i) * TICK_MS);
  }
  const closed = await runtime.incidentTick(closeAt);
  assert.equal(closed.closed.reason, 'recovered');
  assert.equal(state.incident, null, 'the key is free again');

  // The SAME cause opens a NEW incident record (new id, same key) ...
  h.clock.at = reopenAt;
  const second = await runtime.noteAction({ type: 'escalate', cause: 'fd_exhausted', reason: 'budget_exhausted' }, reopenAt);
  assert.ok(second, 'the same cause opens a fresh incident after a close');
  assert.equal(second.key, first.key);
  assert.notEqual(second.id, first.id, 'a reopen is a new incident record');

  // ... but per_key still refuses the relaunch inside 24 h: the cap governs, not the incident slot.
  const refused = await h.agent.onIncident(second);
  assert.equal(refused.reason, 'per_key');
  assert.equal(refused.where, 'local');
  assert.equal(h.spawns.length, 1, 'no second debugger session inside the 24 h window');
});

// The pool-ledger tests (the ones that need the REAL ops instance) live in
// tests/self-restart-peer.test.js — this file stays a light reader (see the reach-cut note at the
// requires above).

test('a judged restart persists with pendingJudgement cleared, so the next boot never re-judges it', async () => {
  const state = policy.initialState(T0);
  state.pendingJudgement = { verdictAt: T0, cause: 'fd_exhausted', restartId: 'restart-test-1', evidenceId: null };
  const snapshots = [];
  const runtime = createJudgingRuntime({
    getState: () => state,
    persist: async () => { snapshots.push(JSON.parse(JSON.stringify(state))); },
    now: () => T0 + 2 * 3600_000, // older than UNJUDGED_MAX_AGE_MS: bootJudgement records `unjudged`
  });
  await runtime.bootJudgement();
  assert.ok(snapshots.length >= 1, 'the outcome was persisted');
  const last = snapshots[snapshots.length - 1];
  assert.equal(last.pendingJudgement, null, 'the persisted state no longer carries the judged verdict');
  assert.equal(last.outcomes.filter((r) => r.restartId === 'restart-test-1').length, 1, 'one outcome row');
  // A second process booting on the persisted state judges nothing again.
  const reborn = createJudgingRuntime({ getState: () => last, persist: async () => { snapshots.push('again'); }, now: () => T0 + 3 * 3600_000 });
  await reborn.bootJudgement();
  assert.equal(snapshots.includes('again'), false, 'no second judgement on the next boot');
});

test('briefFor: a design doc is named only when the caller passes docPath', () => {
  const incident = { key: 'k1', synthetic: true };
  assert.ok(!briefFor({ incident }).includes('## Design doc'));
  const brief = briefFor({ incident, docPath: 'docs/example-design.html' });
  assert.ok(brief.includes('## Design doc\ndocs/example-design.html'));
});
