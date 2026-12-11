'use strict';

// The dev-instance
// kill/restart test under a running lane — the evidence for the lane-survival design. It boots a
// THROWAWAY dev CTM (leased port, scratch data dir; never 3456/3457, never a primary) and drives the
// restart paths this change touches.
// WHAT RUNS HERE, AND WHAT IS STILL `skip`ped
// The restart ATTRIBUTION (`startedBecause.kind`) and the single-instance guard are hermetic with a
// plain spawned CTM child, so they run against a real server.js (steps 2a, 3, 6). The resume cap
// and the stranded-worker rule (step 5) run at MODULE level against the REAL step
// factories, asserting the cap at the module level with the real createLaneResumeStep
// and an injected short value.
// steps 1 and 2b now RUN against a real LANE SESSION. The harness publishes the committed resume
// fixture into `<root>/fake-home/bin` (first on the child's PATH, `CTM_TEST_AGENT_LAUNCH_DISABLED=1`,
// so no real claude/codex/gh can ever be reached), points the child's coding-catalog read at a
// test-owned fake Memda (the render suite's own `tests/rendering/helpers/fake-memda-server.js` — the
// host's live Memda on 3457 is never contacted), and then drives the PRODUCTION program doors over
// HTTP. The lane's session is launched by `lib/program/lane-launch.js`; the pool host is forked
// unref'd, so a SIGKILL of CTM does not reap it.
// The end-to-end half of step 5 (a lead delegating a worker over `POST /api/sessions/delegate` and
// being woken across a restart) runs in step 5a/5b below: the real delegate door against a spawned CTM,
// the real `worker_sessions` row, the real watchdog step, and the real loopback lead-notice drain.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads: the legacy
// brand is private data read at run time, so without it the checkout service unit derives to null and
// the shimmed systemctl read reports unit "null".
require('../tests/helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const H = require('./helpers/lane-survival-harness');
const envFlags = require('../lib/env-flags');
const { createLaneResumeStep, LANE_AUTO_RESUME_MAX } = require('../lib/program/watchdog-lane-resume');
const { createWorkerRestartStrandStep, WORKER_RESTART_STALL_MS, RESTART_LOST_CLASS } = require('../lib/worker-restart-strand');
const { BOOT_LEDGER_PASS_DELAY_MS } = require('../lib/program/watchdog-wiring-steps');
const { ledgerRowFor } = require('../lib/program/progress-ledger');

// One mkdtemp root for the whole file; every child writes under it and teardown removes it.
const ROOT = H.makeRoot();
const CHILDREN = [];
const FAKE_MEMDAS = [];
test.after(async () => {
  // the delegates in steps 5a/5b start a DETACHED oauth-proxy, which by design
  // outlives the CTM that spawned it (and is not adopted by a successor booted with the harness's
  // `MEMDA_DISABLED=1`). `stopCtm` SIGKILLs the CTM — no shutdown hook — so each data dir's proxy is
  // stopped here by the pid its own instance record names, before the scratch root is removed.
  const dataDirs = [...new Set(CHILDREN.map((child) => child.dataDir))];
  // Step 5b's successor boots with the supervisor gate OPEN (see the comment there), so CTM's Memda
  // supervisor spawns a REAL detached Memda daemon into that boot's own `memda-data` dir and on its
  // own leased `MEMDA_PORT`; `stopCtm` SIGKILLs the CTM, so nothing else stops it. Reaped by the pid
  // its own pid file names UNIONed with the listeners on that leased port, after proving the pid runs
  // from this checkout's `packages/agent` AND is one of those two (H.stopMemdaDaemon) — never a bare
  // pid kill, and never by command-line pattern.
  const memdaBoots = [...new Map(CHILDREN.map((child) => [
    `${child.dataDir}:${child.env.MEMDA_PORT}`,
    { dataDir: child.dataDir, memdaPort: Number(child.env.MEMDA_PORT) },
  ])).values()];
  // Snapshot every spawned CTM child's pid BEFORE the reap pops the list, so the post-condition
  // below can name any process group that did not drain.
  const ctmChildPids = CHILDREN.map((child) => child.pid);
  while (CHILDREN.length) await H.stopCtm(CHILDREN.pop());
  // Prove no process remains in ANY CTM child's process group before the scratch root is
  // removed. `stopCtm` reaps the whole group (the child is spawned `detached`, so it leads its own),
  // which collects any grandchild the leader's death orphaned while it stayed in the group — the
  // supervisor's boot-time `npm install` (lib/memda-native-health.js#rebuildMemdaNativeDeps, reached
  // from lib/memda-supervisor.js#bootStart) was exactly such a grandchild, and a leader-only kill left
  // it live in deflake's runner-closure probe. The shim also stops that install from starting at all
  // (`helpers/lane-survival-harness.js#publishNpmShim`); this assertion is the second line of defence,
  // and a leftover here is still the leak it names.
  for (const pid of ctmChildPids) {
    assert.equal(H.groupAlive(pid), false, `no process remains in CTM child ${pid}'s process group after teardown`);
  }
  for (const dataDir of dataDirs) await H.stopOauthProxy(dataDir);
  for (const { dataDir, memdaPort } of memdaBoots) {
    const stopped = await H.stopMemdaDaemon(dataDir, memdaPort);
    // Prove the reap really left nothing behind before the root is deleted. Every pid the reap
    // signalled must be gone (leader AND group), and no process the reap's OWN identity proof would
    // accept may survive. A leftover daemon's runtime workers keep writing into `<root>/step5b/memda-data`
    // (~5 s apart), so `rmSync` below would fail ENOTEMPTY — the symptom this assertion names up front.
    for (const pid of stopped) {
      assert.equal(H.groupAlive(pid), false, `Memda daemon ${pid} process group is gone after teardown`);
      assert.equal(H.pidAlive(pid), false, `Memda daemon ${pid} is gone after teardown`);
    }
    assert.deepEqual(H.memdaDaemonsFor({ dataDir, port: memdaPort }), [],
      `no Memda daemon from this checkout (dataDir ${dataDir}) survived teardown`);
  }
  while (FAKE_MEMDAS.length) await H.stopFakeMemda(FAKE_MEMDAS.pop());
  fs.rmSync(ROOT, { recursive: true, force: true });
});

/** Boot a fresh child under `name`, ready to serve; its ledger path is derived from its data dir. */
async function bootChild(name, extraEnv = {}) {
  const dataDir = H.dataDirFor(ROOT, name);
  const ledgerPath = path.join(dataDir, 'logs', 'restart-ledger.jsonl');
  const port = await H.pickPortNumber();
  const child = H.spawnCtm({ dataDir, port, ledgerPath, extraEnv });
  CHILDREN.push(child);
  await H.waitForReady(child);
  return { child, dataDir, ledgerPath, port };
}

/** Poll until at least `n` boot rows are on disk (each boot writes its row fire-and-forget). */
async function waitForBootRows(ledgerPath, n, label) {
  await H.waitFor(() => H.bootRows(ledgerPath).length >= n, { label: label || `>=${n} boot rows in ${ledgerPath}` });
  return H.bootRows(ledgerPath);
}

/**
 * Manager probe (`lib/restart-ledger.js#readManagerFacts`) is PER PLATFORM, and the harness
 * publishes BOTH shims first on the child's PATH (`helpers/lane-survival-harness.js`, `MGR_SHIM_FILES`):
 * * macOS runs `launchctl print gui/<uid>/com.memda.server` and records `manager.label` +
 * `manager.lastExitCode`; `manager.label` is written ONLY in that branch.
 * * Linux runs `systemctl --user show <the /proc/self/cgroup unit>` and records `manager.unit` (the
 * unit name is whatever cgroup the child was started under — host-derived, never a test constant)
 * plus `manager.result` + `manager.execMainStatus` + `manager.nRestarts`.
 * So assert the facts the HOST's own probe writes. Every asserted value is the shim's own hardcoded
 * output (or the resolved unit's `.service` shape), so a probe that never ran — the pre-shim "empty
 * read" this asserts against — still fails: on Linux `manager.label` is `undefined` by construction.
 */
function assertManagerFactsCameFromShim(manager) {
  assert.ok(manager && typeof manager === 'object', `the boot row carries manager facts: ${JSON.stringify(manager)}`);
  if (manager.platform === 'darwin') {
    assert.equal(manager.label, 'com.memda.server',
      'the manager facts really came from the shimmed launchctl read, not from an empty read');
    assert.equal(manager.lastExitCode, 1,
      `the shimmed launchctl read reported the fixture's last exit code: ${JSON.stringify(manager)}`);
    return;
  }
  assert.match(String(manager.unit || ''), /\.service$/,
    `the manager facts really came from the shimmed systemctl read, not from an empty read: ${JSON.stringify(manager)}`);
  assert.equal(manager.result, 'exit-code',
    `the shimmed systemctl read reported the fixture's Result: ${JSON.stringify(manager)}`);
  assert.equal(manager.execMainStatus, 1,
    `the shimmed systemctl read reported the fixture's ExecMainStatus: ${JSON.stringify(manager)}`);
}

// Steps 1 / 2b — a live lane session driven through a real restart.

// The EM identity every program door is called with (`X-CTM-Session-Id`). `startProgram` only needs a
// non-empty caller id, and no EM session row has to exist for the doors used here.
const EM_SESSION_ID = 'em-lane-survival';

/**
 * Boot a throwaway CTM with the fake provider and a test-owned coding catalog, then drive the
 * PRODUCTION program/lane doors — `program_start` -> `PUT /api/programs/staffing` -> `lane_create`.
 * The lane's session is launched by `lib/program/lane-launch.js` running `<root>/fake-home/bin/claude`
 * (the committed resume fixture in `slow` mode: it paints a ready frame and HOLDS the PTY open
 * mid-turn instead of exiting 1).
 */
async function bootProgramWithLane(name, extraEnv = {}) {
  const dataDir = H.dataDirFor(ROOT, name);
  const ledgerPath = path.join(dataDir, 'logs', 'restart-ledger.jsonl');
  const port = await H.pickPortNumber();
  const memdaPort = await H.pickPortNumber();
  // the real `POST /api/sessions/delegate` starts the oauth proxy
  // (lib/oauth-proxy-supervisor.js), whose port defaults to the owner's 3459. Lease a throwaway
  // port so no test ever binds (or disturbs) 3459; the built-in `anthropic-oauth` route the delegate
  // omits its way into needs no push/probe, so nothing upstream is contacted.
  const oauthProxyPort = await H.pickPortNumber();
  const { binDir } = H.publishFakeProvider(ROOT);

  // The fake Memda is the ONLY responder for CTM's coding-catalog read
  // (lib/api/programs/parts/01-super-agent.js#defaultLoadCatalogItems -> MEMDA_PORT). Without it, CTM
  // would read the host's live Memda on 3457 — a live service and a non-reproducible catalog.
  const fm = H.spawnFakeMemda({ port: memdaPort });
  FAKE_MEMDAS.push(fm);
  await H.waitForFakeMemda(fm);
  const seeded = await H.seedFakeMemdaCatalog(memdaPort);
  assert.equal(seeded.status, 200, `the fake Memda seeds one provider: ${seeded.body}`);

  const env = H.fakeProviderEnv(binDir, {
    MEMDA_PORT: String(memdaPort),
    MEMDA_MCP_GATEWAY_PORT: String(memdaPort),
    OAUTH_PROXY_PORT: String(oauthProxyPort),
    ...extraEnv,
  });
  const child = H.spawnCtm({ dataDir, port, ledgerPath, extraEnv: env });
  CHILDREN.push(child);
  await H.waitForReady(child);

  const start = await H.apiPost(port, '/api/programs', { title: name }, { sessionId: EM_SESSION_ID });
  assert.equal(start.status, 200, `POST /api/programs: ${start.body}`);
  const programId = start.json && start.json.program_id;
  assert.ok(programId, `program_start returns a program_id: ${start.body}`);

  // `said` must NAME the model the owner picked (lib/program/staffing.js#ownerWordsName) or the write
  // is refused `model_not_in_owner_words`; the model must be one the catalog really serves, or
  // `resolveModelOption` refuses `invalid_model`.
  const put = await H.apiRequest(port, 'PUT', '/api/programs/staffing', {
    body: {
      role: 'tl', harness: 'claude-code', model: H.FAKE_CATALOG_MODEL, effort: 'medium',
      said: `use ${H.FAKE_CATALOG_MODEL} for the TL at medium effort`,
    },
    sessionId: EM_SESSION_ID,
  });
  assert.equal(put.status, 200, `PUT /api/programs/staffing: ${put.body}`);

  const lane = await H.apiPost(port, `/api/programs/${programId}/lanes`, {
    slug: `lane-${name}`, lane_class: 'implementation', why_session: 'repo_home', scope_md: ` ${name}`,
  }, { sessionId: EM_SESSION_ID });
  assert.equal(lane.status, 200, `POST /api/programs/:id/lanes: ${lane.body}`);

  return {
    child, dataDir, ledgerPath, port, memdaPort, binDir, env, programId,
    ticket: lane.json && lane.json.ticket_id,
    laneSession: lane.json && lane.json.ctm_session_id,
  };
}

/** The lane's liveness word from the production board read, or null while the store is settling. */
async function laneLiveness(port, programId) {
  const res = await H.apiGet(port, `/api/programs/${programId}/board`, { sessionId: EM_SESSION_ID });
  if (res.status !== 200 || !res.json) return null;
  const lanes = Array.isArray(res.json.lanes) ? res.json.lanes : [];
  return lanes[0] && lanes[0].liveness ? lanes[0].liveness.state : null;
}

const isMachineRestarted = (row) => !!(row.payload && row.payload.reason === 'machine_restarted');

test('step 1: a program + one lane whose session runs the fake provider mid-turn', async () => {
  const ctx = await bootProgramWithLane('step1');
  assert.ok(ctx.laneSession, `the production lane-launch path returned a ctm_session_id: ${JSON.stringify(ctx)}`);

  // The lane's session runs the PUBLISHED fixture — its command line names the fake bin dir, which is
  // FIRST on the child's PATH and guarded by CTM_TEST_AGENT_LAUNCH_DISABLED=1, so a real CLI is
  // unreachable by construction. Still running past the fixture's ready frame proves it is mid-turn
  // (the default fall-through would have exited 1 already).
  const startedAt = Date.now();
  await H.waitFor(
    () => H.processesUnder(ctx.binDir).length >= 1 && Date.now() - startedAt >= 1_200,
    { label: `the fake provider is still running under ${ctx.binDir} (mid-turn, not exited)` },
  );

  await H.waitFor(async () => (await laneLiveness(ctx.port, ctx.programId)) === 'live', {
    label: `the lane session is live on the board (ticket ${ctx.ticket})`,
  });
});

test('step 2b: the lane survives a CTM SIGKILL — live again, boot-window message never `target_gone`, one machine_restarted row names it', async () => {
  // Both watchdog ticks are injected short: the level-triggered resume must reach its verdict inside
  // the test budget, and the one-shot boot-ledger pass (BOOT_LEDGER_PASS_DELAY_MS) must fire.
  const ctx = await bootProgramWithLane('step2b', {
    CTM_PROGRAM_WATCHDOG_MS: '1000',
    CTM_PROGRAM_BOOT_LEDGER_MS: '300',
  });
  await H.waitFor(async () => (await laneLiveness(ctx.port, ctx.programId)) === 'live', {
    label: 'the lane is live before the kill',
  });
  assert.equal(H.readProgramEvents(ctx.dataDir).filter(isMachineRestarted).length, 0, 'no machine_restarted row exists before the restart');

  // SIGKILL CTM ONLY. The lane session's pool host is forked detached/unref'd
  // (lib/session-host-manager/part-02.js), so the PTY and the provider survive.
  const exit = await H.killCtm(ctx.child);
  assert.equal(exit.signal, 'SIGKILL', `CTM was killed, not asked to exit (${JSON.stringify(exit)})`);

  const second = H.spawnCtm({ dataDir: ctx.dataDir, port: ctx.port, ledgerPath: ctx.ledgerPath, extraEnv: ctx.env });
  CHILDREN.push(second);
  await H.waitForReady(second);

  // The boot window is OPEN right now. A lane message posted inside it must never be settled
  // `target_gone` (the incident this whole design exists to prevent).
  const msg = await H.apiPost(ctx.port, `/api/programs/lanes/${ctx.ticket}/message`, { text: 'boot-window message' }, { sessionId: EM_SESSION_ID });
  assert.equal(msg.status, 200, `a lane message during the boot window is accepted: ${msg.body}`);

  // (a) The boot row is attributed `crash` — portably, through the manager shim the harness prepends
  // to the child's PATH, so this holds on a host with no launchd/systemd job at all (seam).
  const rows = await waitForBootRows(ctx.ledgerPath, 2, 'boot rows (step 2b)');
  assert.equal(rows[rows.length - 1].startedBecause.kind, 'crash',
    `a SIGKILL is attributed crash, got ${JSON.stringify(rows[rows.length - 1].startedBecause)}`);
  assertManagerFactsCameFromShim(rows[rows.length - 1].startedBecause.manager);

  // (b) The lane is live again — the pool re-adopted the session, no relaunch needed.
  await H.waitFor(async () => (await laneLiveness(ctx.port, ctx.programId)) === 'live', {
    label: 'the lane session is live again after the restart',
  });

  // (c) The boot-window message is never settled `target_gone`, and it does reach the live lane.
  const msgRows = await H.waitFor(() => {
    const found = H.readProgramEvents(ctx.dataDir).filter((row) => row.kind === 'lane.message');
    return found.length >= 1 ? found : false;
  }, { label: 'the boot-window lane.message row' });
  for (const row of msgRows) {
    assert.notEqual(row.state, 'target_gone',
      `a boot-window lane message must never settle target_gone: ${JSON.stringify(row)}`);
  }
  await H.waitFor(
    () => H.readProgramEvents(ctx.dataDir).some((row) => row.kind === 'lane.message' && row.state === 'delivered'),
    { label: 'the boot-window lane message is delivered to the live lane' },
  );

  // (d) Exactly ONE machine_restarted row, naming this lane.
  const mrRows = await H.waitFor(() => {
    const found = H.readProgramEvents(ctx.dataDir).filter(isMachineRestarted);
    return found.length === 1 ? found : false;
  }, { label: 'exactly one machine_restarted row' });
  const payload = mrRows[0].payload;
  // The row's own cause is the boot row's cause: logCtmBootLine hands its classification to the boot
  // wiring (`S._bootStartedBecause`, server/parts/60-run-boot.js), which the survival step reads.
  assert.equal(payload.started_because && payload.started_because.kind, 'crash',
    `the machine_restarted row carries the boot's own cause: ${JSON.stringify(payload.started_because)}`);
  assert.ok(typeof payload.machine === 'string' && payload.machine.length > 0,
    `the row names the box: ${JSON.stringify(payload.machine)}`);
  assert.equal(payload.lane_count, 1, `the row lists exactly the one lane: ${JSON.stringify(payload.lanes)}`);
  const laneRow = payload.lanes.find((row) => row.ticket_id === ctx.ticket);
  assert.ok(laneRow, `the row names the lane ${ctx.ticket}: ${JSON.stringify(payload.lanes)}`);
  assert.ok(['resumed', 'adopted'].includes(laneRow.state),
    `the lane is named resumed/adopted, got ${JSON.stringify(laneRow)}`);
});

test('step 2: SIGKILL the CTM process only, restart with no browser client — boot row is `crash`', async () => {
  const { child, dataDir, ledgerPath, port } = await bootChild('step2');
  const first = await waitForBootRows(ledgerPath, 1, 'first boot row (step 2)');
  assert.equal(first[first.length - 1].startedBecause.kind, 'first_start', 'a first boot on a fresh dir is first_start');

  // SIGKILL — no shutdown hook runs, so NO clean-shutdown marker is written.
  const exit = await H.killCtm(child);
  assert.equal(exit.signal, 'SIGKILL', 'the child really died from the kill, not a graceful path');
  assert.equal(fs.existsSync(path.join(dataDir, 'clean-shutdown.marker')), false, 'a SIGKILL leaves no clean-shutdown marker');

  // Boot a successor on the SAME data dir + port, with no browser client connected. The boot row is
  // written asynchronously, so poll for it.
  const second = H.spawnCtm({ dataDir, port, ledgerPath });
  CHILDREN.push(second);
  await H.waitForReady(second);
  const rows = await waitForBootRows(ledgerPath, 2, 'second boot row (step 2)');
  const boot = rows[rows.length - 1].startedBecause;
  assert.equal(boot.kind, 'crash', `a SIGKILL'd CTM is attributed crash, got ${JSON.stringify(boot)}`);
});

// Step 3 — graceful API restart is attributed `planned` with the matching restartId.

test('step 3: a graceful API restart is attributed `planned` with the matching restartId', async () => {
  const { child, dataDir, ledgerPath, port } = await bootChild('step3');
  await waitForBootRows(ledgerPath, 1, 'first boot row (step 3)');

  const resp = await H.postRestartCtm(port, { requester: 'lane-survival' });
  assert.equal(resp.status, 200, `POST /api/restart/ctm is accepted; body=${resp.body}`);
  assert.ok(resp.json && resp.json.restart_id, 'the door returns a restart_id');

  const exit = await H.waitForExit(child);
  assert.equal(exit.code, 42, 'the graceful restart exits 42 (launchd KeepAlive respawns it)');

  // The marker carries the SAME restartId, and boot deletes it — read it before the successor boots.
  const marker = H.readJsonFile(path.join(dataDir, 'clean-shutdown.marker'));
  assert.ok(marker, 'the graceful path writes the clean-shutdown marker');
  assert.equal(marker.restartId, resp.json.restart_id, 'the marker names the restart the door minted');
  assert.equal(marker.reason, 'api-restart', 'the door reason rides the marker');

  const second = H.spawnCtm({ dataDir, port, ledgerPath });
  CHILDREN.push(second);
  await H.waitForReady(second);
  const rows = await waitForBootRows(ledgerPath, 2, 'second boot row (step 3)');
  const boot = rows[rows.length - 1].startedBecause;
  assert.equal(boot.kind, 'planned', `a graceful restart is attributed planned, got ${JSON.stringify(boot)}`);
  assert.equal(boot.restartId, resp.json.restart_id, 'the boot row names the SAME restartId the door returned');
});

// Step 4 — the resume cap (module level, real createLaneResumeStep).

test('step 4: the 4th automatic resume within 60 min is not attempted and the lane is reported gone', async () => {
  const WINDOW_MS = 3_600_000;
  const lane = {
    ticketId: 'tkt-step4', programId: 'p1', slug: 'lane-step4', ctmSessionId: 'sess-step4',
    machineId: '', ended: null, modelChoice: null,
  };
  let t = 1_000_000;
  const attempts = [];
  const step = createLaneResumeStep({
    listLiveLanes: () => [lane],
    livenessFor: () => ({ state: 'absent' }), // the session never comes back (the relaunch keeps failing)
    resumeLane: (l, opts) => { attempts.push({ at: t, actor: opts && opts.actor }); return { ok: true }; },
    now: () => t,
    log: () => {},
    bootRestoreSettled: () => true,
    flags: { boolFlag: () => true },
  });

  // Four ticks inside one window: attempts 1..3 run, the 4th is refused by the cap.
  for (let i = 0; i < LANE_AUTO_RESUME_MAX + 1; i += 1) {
    const out = await step.run(t);
    assert.equal(out.ran, true);
    t += 1_000;
  }
  assert.equal(attempts.length, LANE_AUTO_RESUME_MAX, `${LANE_AUTO_RESUME_MAX} automatic resumes, never a 4th`);
  assert.deepEqual(step.cappedLanes(), [lane.ticketId], 'the capped lane is exposed');

  // turns a capped lane into the `lane_gone` ledger fact the EM reads — assert the wiring
  // through the REAL composer (progress-ledger-lane-survival.test.js owns the fuller).
  const row = ledgerRowFor(lane, [], { lane_gone: true }, t);
  assert.equal(row.reason, 'lane_gone', 'a capped lane composes a lane_gone row');
  assert.equal(row.slug, lane.slug, 'the row names the lane');
  assert.equal(row.needs_em, true, 'the row carries needs_em');

  // A NEW window clears the cap: is a rolling window, never a lifetime ban.
  t += WINDOW_MS + 1;
  await step.run(t);
  assert.equal(attempts.length, LANE_AUTO_RESUME_MAX + 1, 'a fresh window allows the next resume');
  assert.deepEqual(step.cappedLanes(), [], 'the lane is no longer over the cap');
});

// Step 5 — stranded waiting lead (module level, real createWorkerRestartStrandStep).

test('step 5: a live worker stalled two windows gets one nudge, then its lead one notice', async () => {
  const STALL_MS = 50; // injected, short; the SOURCE default is asserted unchanged below
  const BOOT_MS = 1_000_000;
  const worker = { ctmSessionId: 'w-step5', parentCtmSessionId: 'lead-step5', title: 'Fix the thing', generation: 1 };
  const nudges = [];
  const notices = [];
  const step = createWorkerRestartStrandStep({
    listStrandedWorkers: () => [worker],
    workerLiveness: () => 'live',
    nudgeWorker: (w, text) => { nudges.push(text); },
    noticeLead: (w, text) => { notices.push(text); },
    lastProgressMs: () => 0, // no provider request / tool call since the boot
    now: () => BOOT_MS + 2 * STALL_MS + 1,
    log: () => {},
    bootRestoreSettled: () => true,
    bootMs: BOOT_MS,
    bootAt: '2026-12-05T00:00:00.000Z',
    bootCause: { kind: 'crash' },
    stallMs: STALL_MS,
    flags: { boolFlag: () => true },
  });

  await step.run(BOOT_MS + STALL_MS + 1);        // first window: one nudge
  assert.equal(nudges.length, 1, 'one nudge after the first stall window');
  assert.equal(notices.length, 0, 'no lead notice yet');

  await step.run(BOOT_MS + STALL_MS + 5);         // still inside the first window: no second nudge
  assert.equal(nudges.length, 1, 'at most one nudge per boot');

  await step.run(BOOT_MS + 2 * STALL_MS + 1);     // second window: the lead notice
  assert.equal(notices.length, 1, 'the lead is woken after 2x the stall window');
  assert.match(notices[0], /has made no progress since CTM restarted at 2026-12-05T00:00:00\.000Z \(crash\)/);
  assert.match(notices[0], /Resume it with memda_resume_worker or stop it\./);

  await step.run(BOOT_MS + 3 * STALL_MS + 1);     // at most one notice per boot
  assert.equal(notices.length, 1, 'at most one lead notice per boot');

  // The source default is 600 000 ms — the test only ever injected the short value.
  assert.equal(WORKER_RESTART_STALL_MS, 600_000, 'the production stall window is unchanged');
  assert.equal(RESTART_LOST_CLASS, 'restart_lost', 'the failure class the strand step stamps is the closed one');

  // with NO env set, the three knobs are the production values, byte for byte — proved on
  // an EMPTY env map (never by mutating process.env), so this cannot pass by reading the host's env.
  assert.equal(envFlags.programWatchdogMs({}), 60_000, 'the default watchdog tick is 60 s');
  assert.equal(envFlags.programBootLedgerMs({}), 60_000, 'the default one-shot boot-pass delay is 60 s');
  assert.equal(envFlags.workerRestartStallMs({}), 600_000, 'the default stall window is 600 s');
  assert.equal(BOOT_LEDGER_PASS_DELAY_MS, 60_000, 'the boot pass\'s own source default is unchanged');
  // …and the override really overrides (the floor included), so the assertions above are not vacuous.
  assert.equal(envFlags.programWatchdogMs({ CTM_PROGRAM_WATCHDOG_MS: '1000' }), 1_000, 'the tick override is honoured');
  assert.equal(envFlags.programWatchdogMs({ CTM_PROGRAM_WATCHDOG_MS: '10' }), 200, 'the tick is floored at 200 ms');
  assert.equal(envFlags.programBootLedgerMs({ CTM_PROGRAM_BOOT_LEDGER_MS: '300' }), 300, 'the boot-pass override is honoured');
  assert.equal(envFlags.workerRestartStallMs({ CTM_WORKER_RESTART_STALL_MS: '50' }), 50, 'the stall override is honoured');
});

// Step 5 — the waiting-lead restart, END TO END through the real doors.

// The real `POST /api/sessions/delegate` mints the worker id itself, so the lead's hook-wake marker
// cannot name it before the call. The lead-level evidence `leadWakeDecision` reads
// (lead-wake.js#armedEvidence -> recentArmedMarker) is "ANY `.armed`/`.delivered` file under the
// lead's own worker-watch dir", so writing one for a placeholder segment forces `lead_wake:'hook'`.
const PLACEHOLDER_ARMED_ID = 'pre-arm';

/**
 * Write `<dataDir>/worker-watch/<lead>/<worker>.armed` EXACTLY as
 * lib/session-create/worker-watch.js#writeArmed does (`{generation, armed_at_ms, pid}`, atomic not
 * needed for a test-side file). Path and escaping come from the module's OWN `armedPathFor`, never a
 * copied path shape. The pid is THIS test process, which is alive, so the reader believes a watcher
 * will wake the lead — no real `claude` runs here, so nothing else writes it.
 */
function armLeadWatch(dataDir, leadId, workerId, generation = 1) {
  const workerWatch = require('../lib/session-create/worker-watch');
  const file = workerWatch.armedPathFor(dataDir, leadId, workerId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ generation, armed_at_ms: Date.now(), pid: process.pid }), { mode: 0o600 });
  return file;
}

/**
 * The fixture process standing in for one delegated worker. The needle is the worker's OWN
 * ctm_session_id, which the launcher puts in the fixture argv (`--session-id <id>`, and the
 * per-session token file `<dataDir>/tokens/<id>` inside `--mcp-config`) — the only reliable needle.
 * The profile name is NOT usable: `ctm-implementation-worker`
 * is only the role JSON's agent name (`lib/create/worker-role-profile.js`), the `legacy` profile
 * does not put it in argv, and a global substring match would also reach other sessions' processes
 * on a busy machine. Scoped to `ctx.binDir` as well, so this can only ever name THIS run's provider.
 */
function workerFixtureProcesses(ctx, workerId) {
  return H.processesMatching(workerId).filter((proc) => proc.command.includes(ctx.binDir));
}

/** Strip terminal control bytes so a nudge delivered through a PTY can be counted as text. */
function visibleText(text) {
  return String(text || '').replace(/[\x00-\x1f\x7f]/g, '');
}

/**
 * Delegate one legacy-profile worker through the REAL `POST /api/sessions/delegate`: the lane session
 * from `bootProgramWithLane()` is the live lead, the brief is a realpath inside the lead's own cwd,
 * and no route/model is named (the built-in `anthropic-oauth` alias needs no push/probe). The brief's
 * title is returned so the notice/nudge text can be matched.
 * @returns {Promise<{res:object, workerId:string, leadCwd:string, briefPath:string, title:string}>}
 */
async function delegateWorkerThroughDoor(ctx, title) {
  const leadCwd = H.readSessionCwd(ctx.dataDir, ctx.laneSession);
  assert.ok(leadCwd, `the lead lane session (${ctx.laneSession}) has a cwd in agent_sessions.project_path`);
  // Force the lead's hook-wake mode BEFORE the delegate so the 201 carries `lead_wake:'hook'`.
  armLeadWatch(ctx.dataDir, ctx.laneSession, PLACEHOLDER_ARMED_ID);
  const briefPath = path.join(leadCwd, `${title.replace(/[^A-Za-z0-9._-]+/g, '-')}.md`);
  fs.writeFileSync(briefPath, `# ${title}\n\nHold the turn open. Make no progress and write no report.\n`);
  const res = await H.apiPost(ctx.port, '/api/sessions/delegate', {
    brief_path: briefPath,
    cwd: leadCwd,
    parent_agent_session_id: ctx.laneSession,
    worker_profile: 'legacy',
    title,
  }, { sessionId: ctx.laneSession });
  const workerId = res.json && res.json.ctm_session_id;
  return { res, workerId, leadCwd, briefPath, title };
}

// The short knobs both e2e tests inject: the watchdog tick and the stall window (both flags are
// registered in lib/env-flags.js; the SOURCE defaults stay 60 000 / 600 000 and are asserted in step 5).
const STALL_ENV = { CTM_PROGRAM_WATCHDOG_MS: '1500', CTM_WORKER_RESTART_STALL_MS: '3000' };
const STALL_MS = Number(STALL_ENV.CTM_WORKER_RESTART_STALL_MS);

/**
 * The runner's own `NODE_OPTIONS` with exactly ONE preload removed: `packages/ctm/tests/env-guard.js`,
 * which installs `tools/lib-test-parent-watchdog.js` in EVERY process that loads it — so every
 * descendant of a test process `exit(75)`s the moment its parent dies ("exiting so this runner cannot
 * spin as an orphan", tests/env-guard.js:36-38).
 *
 * That rule is right for a test FILE and wrong for this test's subject: step 5b stages a CTM SIGKILL
 * whose whole point is that CTM's DETACHED children survive it and are re-adopted — first the OAuth
 * proxy the delegate starts on demand, then the session-host pool holding the worker's PTY
 * (lib/program/lane-launch.js forks it unref'd precisely so a CTM crash does not reap it). Under the
 * runner they do not survive: `<dataDir>/oauth-proxy/oauth-proxy.log` ends
 * `[oauth-proxy] … listening on http://127.0.0.1:<port>` then `[env-guard] parent <ctmPid> is gone
 * (ppid now 1); exiting so this runner cannot spin as an orphan` shortly after the SIGKILL. The
 * successor then has no proxy record to adopt, so `probeLive` (lib/oauth-proxy-supervisor.js#getWorkerBudget)
 * throws and `lib/session-create/worker-boot-retire.js#retireSurvivingWorker` fails CLOSED,
 * stamping the row `ctm_restarted` and killing the worker before can see it. Production carries no
 * such preload, so the SUT's real crash-survival behaviour is only observable with it out of the way.
 *
 * Every OTHER preload stays — above all `hermetic-agent-child-process-preload.js`, the launch guard
 * that makes ("no real claude/codex/gh") true — which is why this strips by NAME instead of
 * rebuilding `NODE_OPTIONS` from a list of its own. A plain shell exports no `NODE_OPTIONS`, so this is
 * a no-op outside the runner (and 5b passes both ways).
 */
function nodeOptionsWithoutEnvGuard(nodeOptions) {
  const tokens = String(nodeOptions || '').split(/\s+/).filter(Boolean);
  const isEnvGuard = (token) => /env-guard\.js["']?$/.test(token);
  const kept = tokens.filter((token) => !isEnvGuard(token));
  assert.ok(!kept.some(isEnvGuard), 'no env-guard preload survives the strip');
  if (tokens.some((token) => token.includes('hermetic-agent-child-process-preload.js'))) {
    assert.ok(kept.some((token) => token.includes('hermetic-agent-child-process-preload.js')),
      'the hermetic agent launch guard is STILL preloaded');
  }
  return kept.join(' ');
}

test('step 5a: a worker whose session is gone after a CTM SIGKILL is settled failed and its lead is woken (the boot census owns this stamp, see below)', async () => {
  const ctx = await bootProgramWithLane('step5a', STALL_ENV);
  await H.waitFor(async () => (await laneLiveness(ctx.port, ctx.programId)) === 'live', {
    label: 'the lead lane is live before the delegate',
  });

  const { res, workerId } = await delegateWorkerThroughDoor(ctx, 'strand-a restart-lost worker');
  assert.equal(res.status, 201, `POST /api/sessions/delegate: ${res.body}`);
  assert.ok(workerId, `the real door returned a worker ctm_session_id: ${res.body}`);
  assert.equal(res.json.parent_ctm_session_id, ctx.laneSession, 'the worker row names the lane session as its lead');
  assert.equal(res.json.worker_profile, 'legacy', 'the legacy profile is what dodged the cli-version gate');
  assert.equal(res.json.lead_wake, 'hook', `the .armed marker forces hook wake: ${res.body}`);

  const bootAt = new Date().toISOString();
  const rowBefore = H.readWorkerRows(ctx.dataDir).find((row) => row.ctm_session_id === workerId);
  assert.ok(rowBefore, 'the worker_sessions row exists before the restart');
  assert.ok(!rowBefore.terminal_at, 'the worker row is not terminal before the restart');
  assert.ok(rowBefore.created_at < bootAt, 'the worker row is created before this boot');

  // SIGKILL CTM AND the worker's own provider process, so the successor finds no LIVE session for the
  // worker: `workerLivenessOf` would read 'absent' (lib/program/watchdog-wiring-deps.js:360-365). The
  // pool host is not targeted — killing the PTY child takes it with it (the successor logs
  // `retired 1 unadopted worker startup task(s)`), which is exactly the state the census settles.
  const victims = workerFixtureProcesses(ctx, workerId);
  assert.ok(victims.length >= 1, `the worker fixture process is running: ${JSON.stringify(workerFixtureProcesses(ctx, workerId))}`);
  const exit = await H.killCtm(ctx.child);
  assert.equal(exit.signal, 'SIGKILL', `CTM was killed, not asked to exit (${JSON.stringify(exit)})`);
  for (const victim of victims) { try { process.kill(victim.pid, 'SIGKILL'); } catch { /* already gone */ } }

  const second = H.spawnCtm({ dataDir: ctx.dataDir, port: ctx.port, ledgerPath: ctx.ledgerPath, extraEnv: ctx.env });
  CHILDREN.push(second);
  await H.waitForReady(second);

  // WHICH pass stamps this row — the successor log lines are quoted verbatim:
  // [restore] retired 1 unadopted worker startup task(s) (restore preamble)
  // [restore] retired 1 worker row(s) whose process did not survive restart (census: server/parts/57-pid-command.js:252)
  // zero `[worker-strand]` lines in the successor log
  // The restore-complete census (`_reloadWorkerSessionMarkersAtBoot` -> lib/session-create/worker-boot-retire.js#retireLostWorker)
  // owns a pre-boot worker row whose session did not survive, and stamps its no-evidence failure
  // (`{class:'transient', code:'ctm_restarted', resumable:true}`, `next_step: resume it with
  // memda_resume_worker`), where the watchdog would write `{class:'restart_lost', startedBecause, at}`.
  // the watchdog's own class (`restart_lost`, lib/worker-restart-strand.js:27) CANNOT reach this row:
  // * the strand step is gated on bootRestoreSettled() (worker-restart-strand.js:111) and the census
  // runs AT settle, i.e. strictly before the first tick, and
  // * its row query selects only `terminal_at IS NULL OR terminal_at = ''`
  // (lib/program/watchdog-wiring-deps.js:289), so after the census there is nothing left to stamp.
  // the watchdog would have to outrank the census for this row, and that needs an edit in the UNSCOPED
  // server/parts/57-pid-command.js:252 (skip pre-boot absent rows while CTM_WORKER_RESTART_STRAND is
  // on); it is reported, not made here. The class equality below is therefore the honest end-to-end
  // outcome of the incident scenario, and the module's own `restart_lost` branch stays pinned by
  // tests/worker-restart-strand.test.js.
  const stamped = await H.waitFor(() => {
    const row = H.readWorkerRows(ctx.dataDir).find((r) => r.ctm_session_id === workerId);
    return row && row.terminal_at ? row : false;
  }, { label: `the successor settles worker ${workerId} terminal` });
  assert.equal(stamped.terminal_status, 'failed', `the row is settled terminal_status=failed: ${JSON.stringify(stamped)}`);
  assert.equal(stamped.failure && stamped.failure.code, 'ctm_restarted',
    `the boot census stamps failure_json.code=ctm_restarted: ${JSON.stringify(stamped.failure)}`);
  assert.equal(stamped.failure && stamped.failure.class, 'transient',
    `... classed transient/resumable (NOT restart_lost): ${JSON.stringify(stamped.failure)}`);

  // The lead's wake: the Stop drain carries a notice (or terminal wake) naming the worker. Drained
  // repeatedly, unions seen, because a terminal notice is consumed by the first successful drain.
  const seen = [];
  const namesWorker = (text) => typeof text === 'string' && text.includes(String(workerId).slice(0, 8));
  await H.waitFor(async () => {
    const drain = await H.drainLeadNotices(ctx.port, ctx.laneSession);
    const list = (drain.json && Array.isArray(drain.json.notices)) ? drain.json.notices : [];
    for (const notice of list) seen.push(notice);
    return seen.some((notice) => namesWorker(notice.text));
  }, { label: 'the terminal-wake notice names the worker' });
  assert.ok(seen.length >= 1, 'the lead drain returned at least one notice');
});

// Step 5b runs under the runner. Two runner-only obstacles are handled: (1) the runner's env-guard
// preload exits every descendant when its parent dies, so this test boots CTM with
// `nodeOptionsWithoutEnvGuard()` (the hermetic agent-launch preload stays); (2) the successor's normal
// Memda boot path is refused by the launch guard, which `server/parts/60-run-boot.js` now survives
// (`bootStart().catch`), so CTM boots degraded instead of exiting fatally.
test('step 5b: a live worker stalled after a CTM SIGKILL gets one nudge, then its lead exactly one notice', async () => {
  const inputFile = path.join(ROOT, 'strand-worker-input.log');
  // `NODE_OPTIONS` minus the runner's env-guard preload: this test's CTM children (the OAuth proxy, the
  // session-host pool holding the worker's PTY) must OUTLIVE the SIGKILL below, and that preload makes
  // every descendant `exit(75)` the moment its parent dies — see nodeOptionsWithoutEnvGuard() for the
  // why every other preload, the launch guard above all, stays. The successor
  // inherits this same env object (it is `ctx.env`), so both boots of this test are covered by one line.
  const ctx = await bootProgramWithLane('step5b', {
    ...STALL_ENV, CTM_FAKE_RESUME_INPUT_FILE: inputFile, NODE_OPTIONS: nodeOptionsWithoutEnvGuard(process.env.NODE_OPTIONS),
  });
  await H.waitFor(async () => (await laneLiveness(ctx.port, ctx.programId)) === 'live', {
    label: 'the lead lane is live before the delegate',
  });

  const { res, workerId } = await delegateWorkerThroughDoor(ctx, 'strand-b stalled worker');
  assert.equal(res.status, 201, `POST /api/sessions/delegate: ${res.body}`);
  assert.ok(workerId, `the real door returned a worker ctm_session_id: ${res.body}`);
  assert.equal(res.json.parent_ctm_session_id, ctx.laneSession, 'the worker row names the lane session as its lead');
  assert.equal(res.json.lead_wake, 'hook', `the .armed marker forces hook wake: ${res.body}`);
  // Arm the REAL (lead, worker) pair too, so the lead-level hook evidence names the worker the notice
  // is about — the same marker a live watcher would have written.
  armLeadWatch(ctx.dataDir, ctx.laneSession, workerId);

  const bootAtIso = new Date().toISOString();
  const rowBefore = H.readWorkerRows(ctx.dataDir).find((row) => row.ctm_session_id === workerId);
  assert.ok(rowBefore && !rowBefore.terminal_at && rowBefore.created_at < bootAtIso,
    `the worker row is non-terminal and predates the restart: ${JSON.stringify(rowBefore)}`);

  // SIGKILL CTM ONLY. The session-host pool is forked detached/unref'd, so the worker PTY survives and
  // the successor re-adopts it LIVE (the precondition).
  // The successor is booted with the harness's `MEMDA_DISABLED` EMPTIED for this boot only. That flag
  // makes lib/hermetic-agent-launch-guard.js#shouldDisableAutonomousServices() true, and
  // server/parts/60-run-boot.js's OAuth-proxy boot-start gate returns false on exactly that predicate
  // (`pdbOwner.isMemdaSupervisorDisabled()`), before it ever asks `MEMDA_AUTH_METHOD` or
  // `hasLiveSurvivor()`. With the gate closed the successor never adopts the proxy step 5a's own delegate
  // started (the first CTM logs `spawned proxy pid=…` even under MEMDA_DISABLED=1, because
  // the delegate path starts it on demand), so the boot retire pass
  // (lib/session-create/worker-boot-retire.js#retireSurvivingWorker) has no proxy to ask — its `probeLive`
  // -> lib/oauth-proxy-supervisor.js#getWorkerBudget throws `proxy_not_running` — and it fails CLOSED,
  // killing the worker and stamping it `ctm_restarted` BEFORE can see it. Probed both ways: with the
  // flag left set the row is `failed`/`transient` and the worker PTY is killed within ~1 s of the boot;
  // with it emptied the boot logs `[restore] kept adopted worker id=… gen=1 (proxy token live)` and the
  // The nudge lands in the worker's PTY. A production restart has no MEMDA_DISABLED at all, so the
  // successor is booted the way production boots one; emptying it is scoped to this one successor, so no
  // other step stops paying the harness's "no real Memda daemon" price. `spawnCtm` spreads `childEnv()`
  // FIRST and `extraEnv` last, so the harness value must be REPLACED here, not deleted — deleting it just
  // lets `childEnv()` put `'1'` back.
  // Under the project's runner (`node bin/run-test-suite.js`) the child env ALSO carries
  // `CTM_TEST_HERMETIC=1` (`tools/lib-test-env.js` sets it for every test child), which is the FIRST of
  // the three OR-inputs to `shouldDisableAutonomousServices` (lib/hermetic-agent-launch-guard.js:370-373),
  // so emptying `MEMDA_DISABLED` alone still leaves the gate shut there and 5b never sees a nudge
  // (in a full-file run the nudge assertion can time out while the same test passes from a plain
  // shell, which has no CTM_TEST_HERMETIC). The whole trio is therefore emptied for this one boot. That
  // does NOT weaken the launch guard: its refusal is driven by `CTM_TEST_AGENT_LAUNCH_DISABLED`
  // (set by `fakeProviderEnv`; lib/hermetic-agent-launch-guard.js:325) and the fake provider is still the
  // first `claude`/`codex` on PATH, so no real agent can start. What it re-enables is CTM's own boot
  // wiring for this successor — its OAuth-proxy supervisor (needed, see above) and its Memda supervisor,
  // which finds the harness's fake Memda listening on the leased MEMDA_PORT and SIGTERMs it
  // (`[memda-supervisor] killAll SIGTERM …`); nothing in 5b needs Memda after the restart, and both the
  // port and the data dir are this test's own, so no process outside them is touched.
  // That re-opened Memda supervisor boot is also what ran an `npm install` here — its
  // boot-time native-dependency repair. It no longer can: `spawnCtm` publishes a no-op npm and points
  // `npm_execpath` at it (see `helpers/lane-survival-harness.js#publishNpmShim` and the `harness:`
  // test below), and it re-sets that key AFTER `extraEnv`, so this successor carries it too. Nothing
  // else about 5b's env changes.
  // A SECOND runner-only obstacle sits in front of the very precondition above, and is removed at this
  // test's own boot call: the runner preloads `tests/env-guard.js` into every test child, and its
  // parent-death watchdog makes CTM's detached children exit the instant the SIGKILL lands — so there is
  // no surviving proxy for the successor to adopt in the first place. See
  // `nodeOptionsWithoutEnvGuard()` for the `oauth-proxy.log` evidence.
  const successorEnv = { ...ctx.env, MEMDA_DISABLED: '', CTM_TEST_HERMETIC: '', MEMDA_SUPERVISOR_DISABLED: '' };
  const exit = await H.killCtm(ctx.child);
  assert.equal(exit.signal, 'SIGKILL', `CTM was killed, not asked to exit (${JSON.stringify(exit)})`);
  const second = H.spawnCtm({ dataDir: ctx.dataDir, port: ctx.port, ledgerPath: ctx.ledgerPath, extraEnv: successorEnv });
  CHILDREN.push(second);
  await H.waitForReady(second);
  const restartAtMs = Date.now();

  // (0) The precondition, asserted rather than assumed: the successor KEPT the adopted worker
  // (row still non-terminal, no `ctm_restarted` stamp) — i.e. the proxy still holds its token and the
  // worker is LIVE. This is the branch it exists for; step 5a's branch is the other.
  const keptRow = H.readWorkerRows(ctx.dataDir).find((row) => row.ctm_session_id === workerId);
  assert.ok(keptRow && !keptRow.terminal_at,
    `the successor kept the adopted worker non-terminal: ${JSON.stringify(keptRow)}\n${second.getLog().slice(-4000)}`);

  // (1) Exactly ONE nudge reaches the worker's PTY. The fixture appends every stdin byte it receives to
  // CTM_FAKE_RESUME_INPUT_FILE (tests/fixtures/resume-agents/claude#paintReadyFrame), so the nudge text
  // lands there and nowhere else.
  const nudgeTail = 'made no progress since then. Continue from where you stopped; report your outcome when the task is done.';
  const occurrences = () => visibleText(fs.existsSync(inputFile) ? fs.readFileSync(inputFile, 'utf8') : '')
    .split(nudgeTail).length - 1;
  await H.waitFor(() => occurrences() >= 1, { label: `the nudge reaches worker ${workerId}'s PTY` });
  assert.equal(occurrences(), 1, 'exactly one nudge reaches the worker PTY');
  assert.match(fs.readFileSync(inputFile, 'utf8'), /CTM on this machine restarted at \d{4}-\d{2}-\d{2}T[0-9:.]+Z \(/,
    'the nudge names the restart instant');

  // (2) After the SECOND stall window the lead gets exactly ONE notice, with the text.
  const noticed = await H.waitFor(async () => {
    const drain = await H.drainLeadNotices(ctx.port, ctx.laneSession);
    const list = (drain.json && Array.isArray(drain.json.notices)) ? drain.json.notices : [];
    return list.length ? list : false;
  }, { label: 'the lead notice arrives' });
  const stallNotices = noticed.filter((notice) => typeof notice.text === 'string'
    && notice.text.includes('has made no progress since CTM restarted at')
    && notice.text.includes('Resume it with memda_resume_worker or stop it.'));
  assert.equal(stallNotices.length, 1, `exactly one stalled-worker notice: ${JSON.stringify(noticed)}`);
  assert.ok(stallNotices[0].text.includes(workerId), `the notice names the worker id: ${stallNotices[0].text}`);
  assert.match(stallNotices[0].text, /CTM restarted at \d{4}-\d{2}-\d{2}T[0-9:.]+Z \(/,
    'the notice names the restart instant');
  // A nudge and a notice are the whole disposition: the worker row must still be non-terminal.
  const rowAfterNotice = H.readWorkerRows(ctx.dataDir).find((row) => row.ctm_session_id === workerId);
  assert.ok(rowAfterNotice && !rowAfterNotice.terminal_at,
    `nudged/noticed a LIVE worker, never stamped it terminal: ${JSON.stringify(rowAfterNotice)}`);

  // (3) No second notice, and no second nudge, over two further stall windows. The wait goes through
  // the shared `waitFor` (default hang guard, never a short timeoutMs — test-timing TM-5).
  const quietUntil = Math.max(Date.now(), restartAtMs) + 2 * STALL_MS + 1_000;
  await H.waitFor(() => Date.now() >= quietUntil, { label: 'two more stall windows elapse with no second notice' });
  assert.equal(occurrences(), 1, 'still exactly one nudge after two more stall windows');
  const after = await H.drainLeadNotices(ctx.port, ctx.laneSession);
  const afterList = (after.json && Array.isArray(after.json.notices)) ? after.json.notices : [];
  assert.equal(afterList.filter((notice) => typeof notice.text === 'string'
    && notice.text.includes('Resume it with memda_resume_worker or stop it.')).length, 0,
  `no second notice for this boot: ${JSON.stringify(afterList)}`);
});

// Step 6 — a second CTM on the same data dir exits 75 and binds no port (live instance).

test('step 6: a second CTM on the same data dir exits 75 and binds no port (live instance)', async () => {
  const { child, dataDir, port } = await bootChild('step6');
  assert.equal((await H.probePort(port)).refused, false, 'the holder is really serving');

  // A second CTM with the SAME data dir (its own lease is refused by the holder's instance lock).
  const secondPort = await H.pickPortNumber();
  const second = H.spawnCtm({ dataDir, port: secondPort, ledgerPath: path.join(dataDir, 'logs', 'second-ledger.jsonl') });
  CHILDREN.push(second);
  const exit = await H.waitForExit(second);

  assert.equal(exit.code, 75, `the second CTM exits EX_TEMPFAIL; log:\n${second.getLog()}`);
  assert.match(second.getLog(), /\[instance-lock\] another CTM holds .*ctm-instance\.sock \(pid \d+\)/, 'the boot log names the holder pid');
  assert.equal((await H.probePort(secondPort)).refused, true, 'the second CTM never bound its TCP port');
  assert.equal((await H.probePort(port)).refused, false, 'the holder is untouched by the refused second');

  // The holder is still the same live process after the refusal.
  assert.equal(child.proc.exitCode, null, 'the holder kept running through the refused second boot');
});

// A test-spawned CTM must never run Memda's dependency repair. The supervisor classifies a
// Memda child exit as `deps_incomplete` and, unless `MEMDA_DEPS_REPAIR === '0'`, runs a one-shot
// `npm install` in packages/agent
// (lib/memda-supervisor.js:370 default, gate at :2309). This pins the child env's switch WITHOUT
// booting a child: `childEnv` is the base `spawnCtm` spreads first, and no caller overrides this key.
//
// `MEMDA_DEPS_REPAIR=0` is NOT the only `npm install` path, and a campaign still leaked one
// from step 5b. The second path is the supervisor's BOOT-TIME native-dependency repair:
// lib/memda-supervisor.js#bootStart (:2892) -> ensureNativeDependenciesReady('boot') (:2894) ->
// nativeDeps.rebuild (:1372) -> lib/memda-native-health.js#rebuildMemdaNativeDeps ->
// lib/memda-native-health.js#executeRepairLane, whose plan pushes `['install','--omit=dev','--loglevel=warn']`.
// Searched, and there is NO `MEMDA_*` switch for it: the only gate is `bootStart` running at all, i.e.
// `!isIntentionallyStopped() && !isMemdaSupervisorDisabled()` (server/parts/60-run-boot.js:299) — the
// SAME predicate (lib/hermetic-agent-launch-guard.js#shouldDisableAutonomousServices = CTM_TEST_HERMETIC
// / MEMDA_DISABLED / MEMDA_SUPERVISOR_DISABLED) that gates the OAuth-proxy boot-start (:314), and
// `isIntentionallyStopped` is in-process state no env or file sets. So `MEMDA_DISABLED=1` covers every
// boot EXCEPT step 5b, which must clear that trio to let the successor adopt the worker's proxy (see
// the 5b comment) — and there the repair really did run: with cwd `<checkout>/packages/agent`, npm
// resolved the workspace ROOT, printed `Removing non-directory <root>/node_modules` (the worktree's
// shared-install symlink) and began reifying a real tree, which broke the still-running child
// (`Cannot find module './lib/stream'`) and the next boot.
//
// The fix is the harness's own `npm_execpath` no-op — `lib/memda-native-health.js#resolveNpmRunner`
// prefers the ambient `npm_execpath` when it names an existing file, which is the SOURCE lane's
// documented seam, so every repair command exits 0 without touching a tree. `spawnCtm` publishes it and
// re-sets the key AFTER `extraEnv`, so a caller cannot re-open the repair. The whole-group reap in
// `stopCtm` stays as the second line of defence for any grandchild that still outlives its leader.
test('harness: the spawned CTM child env disables the Memda deps repair (no real npm install)', () => {
  const probeDataDir = path.join(ROOT, 'child-env-probe');
  // childEnv only stringifies `port`; a literal keeps this assertion off the port broker (no bind).
  const env = H.childEnv({ dataDir: probeDataDir, port: 0, ledgerPath: path.join(probeDataDir, 'restart-ledger.jsonl') });
  assert.equal(env.MEMDA_DEPS_REPAIR, '0',
    'childEnv disables the supervisor deps repair (lib/memda-supervisor.js#depsRepairEnabled): a test must never run npm install');
  assert.equal(env.MEMDA_DISABLED, '1',
    'childEnv disables autonomous Memda services — the ONLY switch that closes bootStart, hence the boot-time npm-install repair; step 5b clears it deliberately');
  // The switch that covers the boots `MEMDA_DISABLED` cannot — the boot-time native repair that
  // step 5b re-opens. Pin the exact path `childEnv` names and prove it is the no-op `spawnCtm` writes.
  const shimPath = path.join(probeDataDir, H.NPM_SHIM_DIR, H.NPM_SHIM_FILE);
  assert.equal(env.npm_execpath, shimPath,
    'childEnv points npm_execpath at the no-op npm (lib/memda-native-health.js#resolveNpmRunner prefers it, so no repair ever runs a real npm)');
  assert.equal(H.publishNpmShim(path.join(probeDataDir, H.NPM_SHIM_DIR)), shimPath,
    'publishNpmShim writes the shim at exactly the path childEnv names');
  assert.match(fs.readFileSync(shimPath, 'utf8'), /process\.exit\(0\);/,
    'the shim is a no-op: it exits 0 and touches no tree');
});
