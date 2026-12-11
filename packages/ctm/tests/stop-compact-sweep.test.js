'use strict';

// @test-inputs: ../lib/stop-compact.js ../lib/program/park-wiring.js ../lib/api/ingress.js ../lib/program/park.js ../lib/migrations/v64-program-store.js ../server/state.js ../server/parts/06-run-ctm.js ../server/parts/26-record-lifecycle.js ../server/parts/27-state-sync.js ../lib/read-pool-extension-ops.js ../lib/read-pool-op-registry.js

// The stop-compaction sweep: the
// TIMER caller (`runStopCompactSweep`), its production reader set
// (lib/program/park-wiring.js#buildStopCompactDeps) and the Stop-hook caller
// (lib/api/ingress.js#maybeStopCompact). Tier: unit — a fake `S`, a fake read pool, an in-memory
// sqlite program store. No port, no PTY, no process.env write, no child process; every id is invented.
// The gain gate is ON by default in source, so the existing tests run with it.

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');

const { PROGRAM_STORE_DDL } = require('../lib/migrations/v64-program-store');
const stopCompact = require('../lib/stop-compact');
const wiring = require('../lib/program/park-wiring');
const ingress = require('../lib/api/ingress');
// The timer caller itself, the module that OWNS the read pool, and the two
// collaborators the sweep's non-stop-compact stages touch (see the test at the foot of this file).
const serverState = require('../server/state');
const stateSync = require('../server/parts/27-state-sync');
const runCtm = require('../server/parts/06-run-ctm');
const recordLifecycle = require('../server/parts/26-record-lifecycle');

const { STOP_COMPACT } = stopCompact;

const OPEN_DBS = [];
test.after(() => { for (const db of OPEN_DBS) db.close(); });

test.beforeEach(() => stopCompact._resetForTests());

// ── fixtures ────────────────────────────────────────────────────────────────────────────────────

// The wiring uses the REAL clock (`resolveNow` with no injected `now`), so the fixtures hang off it:
// "quiet for 40 min" and "idle 31 min" must mean that at the moment of the call, not in 2026-05.
const NOW = Date.now();
const EM = 'sess-invented-em';
const TL = 'sess-invented-tl';
const OWNER = 'sess-invented-owner';

const ISO = (ms) => new Date(ms).toISOString();

/** The program store: one program, an EM member, a TL lane, and every row an invented id. */
function programStore({ laneEnded = false } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  db.exec(PROGRAM_STORE_DDL);
  db.prepare('INSERT INTO programs VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run('prog-invented', 'sa-invented', 'Invented Program', EM, '{}', 1, 'active', ISO(NOW), ISO(NOW), null);
  db.prepare('INSERT INTO program_members (ctm_session_id, program_id, role, ticket_id, joined_at) VALUES (?,?,?,?,?)')
    .run(EM, 'prog-invented', 'em', null, ISO(NOW));
  db.prepare('INSERT INTO program_members (ctm_session_id, program_id, role, ticket_id, joined_at) VALUES (?,?,?,?,?)')
    .run(TL, 'prog-invented', 'tl', 'T-INVENTED', ISO(NOW));
  db.prepare(`INSERT INTO program_lanes
    (ticket_id, program_id, slug, title, lane_class, why_session, scope_md, source_md, repo_root,
     ctm_session_id, machine_id, harness, model_choice_json, placement_json, waiting_on_json,
     stall_count, delivery_error, ended_json, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run('T-INVENTED', 'prog-invented', 'invented-lane', 'Invented lane', 'implementation', 'multi_wp',
      // machine_id '' — a LOCAL lane (lib/program/lane-close.js:174 reads any non-empty machine_id as
      // remote, and the local box is the only one that may close a lane).
      'scope', '', '/repo', TL, '', 'claude-code', '{}', null, null, 0, null,
      laneEnded ? JSON.stringify({ at: ISO(NOW - 3600000), keep_session: false }) : null, ISO(NOW), ISO(NOW));
  return db;
}

/**
 * A fake server state: `quietMs` ago is when each session last moved, `ctx` is what the usage ledger
 * answers, and the label/unreadable knobs are per test. `agentStamps` is the knob: the
 * status ledger's model-side stamp per session id (`lastAgentOutputAt` — "the model wrote words"),
 * as opposed to the PTY/broadcast stamps the same ledger object also carries.
 */
function fakeServer({ db = null, sessions = [], lifecycle = {}, verdicts = {}, ownerHold = null, draftOpen = false, ledger = {}, agentStamps = {} } = {}) {
  const map = new Map();
  for (const session of sessions) map.set(session.id, session);
  const submits = [];
  const diagnostics = [];
  const S = {
    sessions: map,
    getSession: (id) => map.get(id) || null,
    dbModule: { getDbPath: () => ':memory:', getDomainDb: () => db },
    normalizeAgentType: (t) => (typeof t === 'string' ? t.toLowerCase() : ''),
    detectAgentType: () => '',
    isWorkerSessionObj: (s) => !!s && s.agentRole === 'worker',
    _statusLedgerFor: (s) => ({ providerTurnView: () => null, lastAgentEvidenceAt: 0, lastAgentOutputAt: 0, ...(agentStamps[s && s.id] || {}) }),
    _statusLedgerVerdict: (session) => verdicts[session.id] || { status: 'idle', reason: 'idle:hook-stop', turnOpen: false },
    _sessionLifecycleView: (session) => lifecycle[session.id] || { isActiveTab: false, lastFocusedAt: 0, hasBackgroundShell: false, providerTurnOpen: false },
    ownerHold: { get: () => ownerHold, draftOpen: () => draftOpen },
    remoteSessionsApi: {
      _sendRemoteTerminalSubmission: (auth, sessionId, text, opts) => { submits.push({ sessionId, text, opts }); return { ok: true }; },
    },
    errorSink: { report: () => {} },
  };
  return { S, submits, diagnostics, io: { runReadPoolOp: ledger.runReadPoolOp, recordDiagnostic: (id, event, fields) => diagnostics.push({ id, event, fields }) } };
}

/** A quiet lane session: it last moved 40 min ago (past BOTH agent floors the sweep filters on). */
function quietSession(id, overrides = {}) {
  return {
    id,
    ptyProcess: { pid: 4242 },
    agentType: 'claude-code',
    cmd: 'claude',
    lastPtyActivity: NOW - 2400000,
    lastMeaningfulActivityAt: NOW - 2400000,
    ...overrides,
  };
}

/** The usage-ledger answer the wiring reads: one row with the four context columns. */
function ledgerRow({ ctx = 210000, lastCallAtMs = NOW - 1860000 } = {}) {
  return { input: ctx - 205000, cache_read: 200000, cache_write_5m: 3000, cache_write_1h: 2000, ts: lastCallAtMs };
}

// ── The sweep is what fires a session that went quiet without a Stop ─────────────────────

test('the sweep compacts a background-idle session that never got a Stop', async () => {
  const db = programStore();
  const { S, submits, io } = fakeServer({
    db,
    sessions: [quietSession(TL)],
    // The owner's case 2: a LIVE background shell — the ledger reports it as running/background:…
    lifecycle: { [TL]: { isActiveTab: false, lastFocusedAt: 0, hasBackgroundShell: true, backgroundCount: 1, providerTurnOpen: false } },
    verdicts: { [TL]: { status: 'running', reason: 'background:terminal', turnOpen: false } },
    ledger: { runReadPoolOp: async () => ({ calls: [ledgerRow()] }) },
  });
  const summary = await stopCompact.runStopCompactSweep({ trigger: 'sweep', ...wiring.buildStopCompactDeps(S, io) });
  assert.deepEqual(summary, { asked: 1, compacted: [TL], skipped: 0, none: 0 });
  assert.equal(submits.length, 1);
  assert.match(submits[0].text, /^\/compact Focus: lane invented-lane \(T-INVENTED\);/);
  assert.deepEqual(submits[0].opts, { messageId: `stop-compact-${TL}-${NOW - 1860000}`, source: 'program-lane', action: 'submit-prompt', deliveryPath: 'program-event' });
});

test('a session that moved inside the idle floor is never even asked', async () => {
  const db = programStore();
  const { S, io } = fakeServer({
    db,
    sessions: [quietSession(TL, { lastPtyActivity: NOW - 300000 })], // 5 min ago
    ledger: { runReadPoolOp: async () => ({ calls: [ledgerRow()] }) },
  });
  const summary = await stopCompact.runStopCompactSweep({ trigger: 'sweep', ...wiring.buildStopCompactDeps(S, io) });
  assert.deepEqual(summary, { asked: 0, compacted: [], skipped: 0, none: 0 });
});

// ── the cost filter reads the MODEL-CALL clock, not the last paint ───────────────────────
//
// A post-idle sweep can skip fewer sessions than the ctx/class rules admit: the sweep's cost filter,
// reading the PTY/lifecycle stamps, never even asked. `listSessions` now compares its floor against the
// session's last model call, the same clock the idle band is measured on.

test('a chatty PTY does not hide a session whose model has been idle 35 min', async () => {
  const db = programStore();
  const thirtyFiveMinutes = NOW - 2100000; // inside the [30, 50) min warm band
  const session = quietSession(TL, {
    // Everything a TUI redraw, a background job's output, a restore repaint or a state-sync broadcast
    // moves — all of it fresh, and all of it was enough to hide this session from every sweep.
    lastPtyActivity: NOW - 60000,
    _lastRawPtyOutputAt: NOW - 60000,
    lastMeaningfulActivityAt: NOW - 60000,
    // The session's last MODEL CALL, carried by the in-memory ctx badge the model chip renders
    // (Claude's last usage record) — 35 min ago, the clock the warm band is measured on.
    _lastTokenSummary: { ctx: 250000, breakdown: { lastUsageAt: ISO(thirtyFiveMinutes) } },
  });
  const { S, submits, io } = fakeServer({
    db,
    sessions: [session],
    ledger: { runReadPoolOp: async () => ({ calls: [ledgerRow({ ctx: 250000, lastCallAtMs: thirtyFiveMinutes })] }) },
  });
  const deps = wiring.buildStopCompactDeps(S, io);
  assert.deepEqual(deps.listSessions(), [TL], 'idle by its last model call, so the sweep must enumerate it');
  assert.equal(deps.viewOf(TL).modelCallAtMs, thirtyFiveMinutes, 'the view carries the model-call stamp');
  const summary = await stopCompact.runStopCompactSweep({ trigger: 'sweep', ...deps });
  assert.deepEqual(summary, { asked: 1, compacted: [TL], skipped: 0, none: 0 });
  assert.equal(submits.length, 1);
  assert.match(submits[0].text, /^\/compact Focus: lane invented-lane \(T-INVENTED\);/);
});

test('a transcript-growth stamp is NOT a model call — the badge\'s own request time is', async () => {
  const db = programStore();
  const thirtyFiveMinutes = NOW - 2100000;
  const codex = quietSession(TL, {
    agentType: 'codex-cli',
    cmd: 'codex',
    lastPtyActivity: NOW - 60000,
    lastMeaningfulActivityAt: NOW - 60000,
    // A Codex `token_count` badge: the provider's own request time rides `breakdown.lastUsageAt`
    // (lib/session-token-usage.js:722) — that, and only that, is the clock.
    _lastTokenSummary: { ctx: 250000, window: 272000, breakdown: { lastUsageAt: ISO(thirtyFiveMinutes) } },
  });
  const { S, submits, io } = fakeServer({
    db,
    sessions: [codex],
    // `lastAgentOutputAt` is transcript growth / agent output / a busy line
    // (lib/program/watchdog-wiring.js:239-262) — a `/compact` this rule submits writes a user record
    // and its boundary and "Not enough messages" lines grow the transcript too. Read as a model call it
    // re-dated the anchor on every compaction the rule itself performed (the re-fire loop),
    // so it is NOT evidence of a call and must not move the clock.
    agentStamps: { [TL]: { lastAgentOutputAt: NOW - 60000 } },
    ledger: { runReadPoolOp: async () => ({ calls: [] }) },
  });
  const deps = wiring.buildStopCompactDeps(S, io);
  assert.equal(deps.viewOf(TL).modelCallAtMs, thirtyFiveMinutes, 'the badge request time, never the transcript stamp');
  assert.deepEqual(await stopCompact.runStopCompactSweep({ trigger: 'sweep', ...deps }),
    { asked: 1, compacted: [TL], skipped: 0, none: 0 });
  assert.deepEqual(submits.map((entry) => entry.text), ['/compact']);
});

test('a session with transcript-growth evidence ONLY has no anchor and is never asked', async () => {
  const db = programStore();
  // Identical to the fixture above except that the badge carries no request time of its own — the
  // shape used to accept on the ledger stamp alone; activity is not a call, so there is no
  // anchor, the sweep's cost filter never enumerates it, and a direct run skips on its own reason.
  const codex = quietSession(TL, {
    agentType: 'codex-cli',
    cmd: 'codex',
    lastPtyActivity: NOW - 60000,
    lastMeaningfulActivityAt: NOW - 60000,
    _lastTokenSummary: { ctx: 250000, window: 272000 },
  });
  const { S, submits, diagnostics, io } = fakeServer({
    db,
    sessions: [codex],
    agentStamps: { [TL]: { lastAgentOutputAt: NOW - 2100000 } },
    ledger: { runReadPoolOp: async () => ({ calls: [] }) },
  });
  const deps = wiring.buildStopCompactDeps(S, io);
  assert.equal(deps.viewOf(TL).modelCallAtMs, null, 'no model request, no anchor');
  assert.deepEqual(deps.listSessions(), []);
  assert.equal(await stopCompact.runStopCompact(TL, deps), 'skipped');
  assert.deepEqual(submits, []);
  assert.deepEqual(
    diagnostics.filter((entry) => entry.event === 'stop-compact-skipped').map((entry) => entry.fields.reason),
    ['unreadable'], // a badge with no request time is `unreadable`, never a fire
  );
});

test('with NO model-call evidence the activity stamps are still the filter (no new noise)', async () => {
  const db = programStore();
  // A session whose box holds no model-request reading at all is judged by the activity stamps in the
  // sweep's COST FILTER only (`cachedContextOf` no longer falls back to them — a session with no
  // request time has no anchor and skips, see the test above), so a fresh PTY still keeps it out of
  // the sweep (and out of the skip rows) exactly as before.
  const chatty = quietSession(TL, { lastPtyActivity: NOW - 60000, lastMeaningfulActivityAt: NOW - 60000 });
  const { S, io } = fakeServer({ db, sessions: [chatty], ledger: { runReadPoolOp: async () => ({ calls: [ledgerRow()] }) } });
  const deps = wiring.buildStopCompactDeps(S, io);
  assert.equal(deps.viewOf(TL).modelCallAtMs, null);
  assert.deepEqual(deps.listSessions(), []);
  assert.deepEqual(await stopCompact.runStopCompactSweep({ trigger: 'sweep', ...deps }),
    { asked: 0, compacted: [], skipped: 0, none: 0 });
});

// ── The compaction loop ────────────────────────────────────────────────────────────────
//
// Telemetry (`session_diagnostics`, one idle EM, session class `em`): several `stop-compact` rows,
// evenly spaced, every one `mode: sweep`, over a session whose last real assistant reply predated them.
// The anchor of each fire (fire − idle_ms) was the PREVIOUS fire's own transcript activity — its
// `/compact` user record, its `compact_boundary` line, its "Not enough messages to compact." output.
// The gate read `lastAgentOutputAt` — transcript growth — as the last model call, so every compaction
// this rule itself performed re-dated the anchor, changed the idle-episode key and defeated the rule.

test('a stop-compact submit and its own output never re-open the idle episode', async () => {
  const db = programStore();
  const STEP = 31 * 60000;                 // a steady cadence just past the idle floor
  const t0 = Date.now() - 6 * 3600000;     // the session's last real model request (well in the past,
                                           //  so the sweep's real-clock cost filter still admits it)
  const session = quietSession(EM, {
    _lastTokenSummary: { ctx: 160000, breakdown: { lastUsageAt: ISO(t0) } },
  });
  const agentStamps = { [EM]: { lastAgentOutputAt: t0 } };
  const { S, submits, diagnostics, io } = fakeServer({
    db,
    sessions: [session],
    agentStamps,
    // The live session's reading: no usage-ledger row, so come off the in-memory badge.
    ledger: { runReadPoolOp: async () => ({ calls: [] }) },
  });
  const deps = wiring.buildStopCompactDeps(S, io);

  let fires = 0;
  for (let step = 0; step < 5; step += 1) {
    const now = t0 + (step + 1) * STEP;    // 31, 62, 93, 124, 155 min after the model call
    const activity = now - STEP;           // the previous fire's own /compact prompt + its output
    // Every stamp a submitted `/compact` moves and a model call does not: the echoed prompt (PTY), the
    // boundary line and the "Not enough messages" line (transcript growth / agent output lines).
    session.lastPtyActivity = activity;
    session._lastRawPtyOutputAt = activity;
    session.lastMeaningfulActivityAt = activity;
    session.lastAgentOutputAt = activity;
    agentStamps[EM] = { lastAgentOutputAt: activity, lastAgentEvidenceAt: activity };
    for (let pass = 0; pass < 2; pass += 1) { // the 60 s sweep sees one state twice
      const summary = await stopCompact.runStopCompactSweep({ trigger: 'sweep', ...deps, now: () => now });
      fires += summary.compacted.length;
    }
  }

  assert.equal(fires, 1, 'ONE compaction per idle episode: five sweeps over 2 h, one submit');
  assert.equal(submits.length, 1);
  assert.equal(deps.viewOf(EM).modelCallAtMs, t0, 'the anchor is still the model call after 2 h of activity');
  const fired = diagnostics.filter((entry) => entry.event === 'stop-compact');
  assert.equal(fired.length, 1);
  assert.equal(fired[0].id, EM);
  assert.equal(fired[0].fields.ctx, 160000);
  assert.equal(fired[0].fields.class, 'em');
  assert.equal(fired[0].fields.mode, 'sweep');
});

test('a recorded compaction holds, and a NEW model call opens a new episode', async () => {
  const db = programStore();
  const t0 = Date.now() - 6 * 3600000;
  const session = quietSession(EM, {
    _lastTokenSummary: { ctx: 160000, breakdown: { lastUsageAt: ISO(t0) } },
  });
  const { S, submits, diagnostics, io } = fakeServer({ db, sessions: [session], ledger: { runReadPoolOp: async () => ({ calls: [] }) } });
  const deps = wiring.buildStopCompactDeps(S, io);
  const parkModule = require('../lib/program/park');
  parkModule._resetForTests();
  try {
    // The stop fires once…
    const first = await stopCompact.runStopCompactSweep({ trigger: 'sweep', ...deps, now: () => t0 + 31 * 60000 });
    assert.deepEqual(first, { asked: 1, compacted: [EM], skipped: 0, none: 0 });

    // …the compaction it produced is RECORDED (the boundary observer, lib/program/park.js#noteCompaction)…
    parkModule.noteCompaction({ ctmSessionId: EM, at: t0 + 32 * 60000, postTokens: 30000, trigger: 'manual' });
    // …and no new model call arrives, only the session's own compaction output.
    session.lastPtyActivity = t0 + 33 * 60000;
    session.lastMeaningfulActivityAt = t0 + 33 * 60000;
    const held = await stopCompact.runStopCompactSweep({ trigger: 'sweep', ...deps, now: () => t0 + 40 * 60000 });
    assert.deepEqual(held, { asked: 1, compacted: [], skipped: 1, none: 0 }, 'already-compacted: no second submit');
    assert.equal(submits.length, 1);
    // Rule 2, now that the anchor is the model call: the recorded compaction is AFTER it.
    assert.deepEqual(
      diagnostics.filter((entry) => entry.event === 'stop-compact-skipped').map((entry) => entry.fields.reason),
      ['already-compacted'],
    );

    // A NEW real model call (the session worked again) at 30-50 min idle: a new episode, a second fire.
    const t1 = t0 + 60 * 60000;
    session._lastTokenSummary = { ctx: 240000, breakdown: { lastUsageAt: ISO(t1) } };
    session.lastPtyActivity = t1;
    session.lastMeaningfulActivityAt = t1;
    const second = await stopCompact.runStopCompactSweep({ trigger: 'sweep', ...deps, now: () => t1 + 31 * 60000 });
    assert.deepEqual(second, { asked: 1, compacted: [EM], skipped: 0, none: 0 }, 'a new call starts a new episode');
    assert.equal(submits.length, 2);
    assert.match(submits[1].text, /^\/compact Focus: program /);
  } finally { parkModule._resetForTests(); }
});

test('the cost filter uses EACH session\'s own floor', async () => {
  const db = programStore();
  const elevenMinutes = NOW - 660000; // past Codex's 10, inside Claude's 30
  const codex = quietSession(TL, {
    agentType: 'codex-cli', cmd: 'codex',
    lastPtyActivity: elevenMinutes, lastMeaningfulActivityAt: elevenMinutes,
  });
  const { S, submits, io } = fakeServer({
    db,
    sessions: [codex],
    ledger: { runReadPoolOp: async () => ({ calls: [ledgerRow({ lastCallAtMs: elevenMinutes })] }) },
  });
  const deps = wiring.buildStopCompactDeps(S, io);
  assert.deepEqual(deps.listSessions(), [TL], 'a Codex session is enumerated from its own 10 minutes');
  const swept = await stopCompact.runStopCompactSweep({ trigger: 'sweep', ...deps });
  assert.deepEqual(swept, { asked: 1, compacted: [TL], skipped: 0, none: 0 });
  assert.deepEqual(submits.map((entry) => entry.text), ['/compact']);

  // A CLAUDE session in the SAME 11-minute window is never enumerated: its own floor is 30 minutes, so
  // the sweep never asks it and therefore logs no `too-soon` row for it either.
  const claude = quietSession(EM, { lastPtyActivity: elevenMinutes, lastMeaningfulActivityAt: elevenMinutes });
  const other = fakeServer({
    db: programStore(),
    sessions: [claude],
    ledger: { runReadPoolOp: async () => ({ calls: [ledgerRow({ lastCallAtMs: elevenMinutes })] }) },
  });
  const claudeDeps = wiring.buildStopCompactDeps(other.S, other.io);
  assert.deepEqual(claudeDeps.listSessions(), [], 'inside its own 30 minutes it is filtered out before the decision');
  assert.deepEqual(await stopCompact.runStopCompactSweep({ trigger: 'sweep', ...claudeDeps }),
    { asked: 0, compacted: [], skipped: 0, none: 0 });
  assert.deepEqual(other.submits, []);
  assert.deepEqual(other.diagnostics, [], 'never asked, so not even the deduped `too-soon` row is written');

  // And the floor is the SESSION's own, not a global minimum: at 31 minutes BOTH agents are enumerated
  // (the Claude decision then runs and refuses it on its own ledger reading, exactly as before).
  const thirtyOneMinutes = NOW - 1860000;
  const idle31 = fakeServer({
    db: programStore(),
    sessions: [quietSession(EM, { lastPtyActivity: thirtyOneMinutes, lastMeaningfulActivityAt: thirtyOneMinutes })],
    ledger: { runReadPoolOp: async () => ({ calls: [ledgerRow()] }) },
  });
  const idleDeps = wiring.buildStopCompactDeps(idle31.S, idle31.io);
  assert.deepEqual(idleDeps.listSessions(), [EM]);
  assert.equal(await stopCompact.runStopCompact(EM, idleDeps), 'compacted');
  assert.equal(STOP_COMPACT.CODEX_MIN_IDLE_MS, 600000);
  assert.equal(STOP_COMPACT.MIN_IDLE_MS, 1800000);
});

test('the sweep skips an exited or deferred session and never asks a worker', async () => {
  const db = programStore();
  const worker = quietSession('sess-invented-worker', { agentRole: 'worker' });
  const exited = quietSession('sess-invented-exited', { _exited: true });
  const { S, io } = fakeServer({ db, sessions: [worker, exited, quietSession(TL)], ledger: { runReadPoolOp: async () => null } });
  const deps = wiring.buildStopCompactDeps(S, io);
  assert.deepEqual(deps.listSessions(), [TL]);
});

test('one bad session never stops the pass, and the summary counts what happened', async () => {
  const db = programStore();
  const { S, submits, io } = fakeServer({
    db,
    sessions: [quietSession(EM), quietSession(TL), quietSession(OWNER)],
    ledger: { runReadPoolOp: async () => ({ calls: [ledgerRow()] }) },
  });
  const deps = wiring.buildStopCompactDeps(S, io);
  const viewOf = deps.viewOf;
  deps.viewOf = (id) => { if (id === EM) throw new Error('lifecycle view unavailable'); return viewOf(id); };
  const summary = await stopCompact.runStopCompactSweep({ trigger: 'sweep', ...deps });
  assert.equal(summary.asked, 3);
  // The EM's throw is isolated (skipped); the TL lane AND the owner tab both fire now — the ruling makes
  // an owner tab an eligible class, so it is compacted like a lane.
  assert.deepEqual(summary.compacted, [TL, OWNER]);
  assert.equal(summary.skipped, 1);
  assert.equal(submits.length, 2);
});

test('the sweep is single-flight and disabled is silent', async () => {
  let enumerations = 0;
  const { S, io } = fakeServer({ db: programStore(), sessions: [quietSession(TL)], ledger: { runReadPoolOp: async () => null } });
  const deps = wiring.buildStopCompactDeps(S, io);
  const listSessions = deps.listSessions;
  deps.listSessions = () => { enumerations += 1; return listSessions(); };
  const first = stopCompact.runStopCompactSweep({ ...deps });
  const second = stopCompact.runStopCompactSweep({ ...deps });
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(a, b);
  assert.equal(enumerations, 1);
  assert.deepEqual(await stopCompact.runStopCompactSweep({ enabled: false, listSessions: () => { throw new Error('must not enumerate'); } }),
    { asked: 0, compacted: [], skipped: 0, none: 0 });
});

// ── the reader set ──────────────────────────────────────────────────────────────────────────────

test('ctxOf reads the LEAD\'s newest ledger row and sums its four context columns', async () => {
  const calls = [];
  const { S, io } = fakeServer({
    db: programStore(),
    sessions: [quietSession(TL)],
    ledger: { runReadPoolOp: async (op, payload, options) => { calls.push({ op, payload, options }); return { calls: [ledgerRow()] }; } },
  });
  const deps = wiring.buildStopCompactDeps(S, io);
  // A one-row window has no drop, so floorCtx is 0 and the decision falls to the prior.
  // An ANSWERED ledger page is tagged `source: 'ledger'`, and carries the badge's window
  // (this fixture's session has no badge, so 0 = unknown).
  assert.deepEqual(await deps.ctxOf(TL), { ctx: 210000, lastCallAtMs: NOW - 1860000, floorCtx: 0, window: 0, source: 'ledger' });
  assert.deepEqual(calls, [{
    op: 'readUsageLedgerCalls',
    // The reader also asks for the freshness verdict (usage_files watermark vs the file's stat).
    // The same op now asks for FLOOR_WINDOW_CALLS rows (one read serves ctx AND the floor).
    payload: { dbPath: ':memory:', ctmSessionId: TL, limit: STOP_COMPACT.FLOOR_WINDOW_CALLS, scopeRoles: ['self'], leadOnly: true, withFreshness: true },
    options: { timeoutMs: wiring.LEDGER_READ_TIMEOUT_MS },
  }]);
  assert.equal(wiring.contextTokensOf({ input: 1, cache_read: 2, cache_write_5m: 3, cache_write_1h: 4 }), 10);
  assert.equal(wiring.contextTokensOf(null), 0);
});

test('a ledger read that throws (or times out) is `behind`, never a badge reading with an opinion', async () => {
  // This is the fire itself — the catch used to fall through to the
  // badge, whose anchor carries no freshness. The badge now ships WITH `behind`, so the rule defers.
  // The ledger op fails; the (different) telemetry op still answers. That is the production shape: one
  // busy database is not a dead read pool.
  const failingOp = async (op) => { if (op === 'readUsageLedgerCalls') throw new Error('pool down'); return { rows: [] }; };
  const throwing = fakeServer({ db: programStore(), sessions: [quietSession(TL)], ledger: { runReadPoolOp: failingOp } });
  const deps = wiring.buildStopCompactDeps(throwing.S, throwing.io);
  assert.deepEqual(await deps.ctxOf(TL),
    { ctx: NaN, lastCallAtMs: 0, window: 0, behind: true, source: 'badge-after-ledger-error' });
  assert.equal(await stopCompact.runStopCompact(TL, deps), 'skipped');
  assert.deepEqual(throwing.submits, []);
  assert.deepEqual(throwing.diagnostics.map((entry) => entry.fields.reason), ['ledger-behind']);

  // The same path with a badge PRESENT: the badge supplies the numbers, `behind` still refuses.
  const badge = quietSession(TL, { _lastTokenSummary: { ctx: 300000, window: 1000000, breakdown: { lastUsageAt: ISO(NOW - 2760000) } } });
  const withBadge = fakeServer({ db: programStore(), sessions: [badge], ledger: { runReadPoolOp: failingOp } });
  const badgeDeps = wiring.buildStopCompactDeps(withBadge.S, withBadge.io);
  const reading = await badgeDeps.ctxOf(TL);
  assert.equal(reading.behind, true);
  assert.equal(reading.source, 'badge-after-ledger-error');
  assert.equal(reading.ctx, 300000);
  assert.equal(reading.window, 1000000);
  assert.equal(await stopCompact.runStopCompact(TL, badgeDeps), 'skipped');
  assert.deepEqual(withBadge.submits, []);
});

test('an ANSWERED page with zero calls is a real badge reading (no `behind`)', async () => {
  // A Codex program session has no usage-ledger row at all. The page ANSWERED — that is not an
  // error — so the badge anchor is read the normal way.
  const codex = idle31CodexSession({ _lastTokenSummary: { ctx: 210000, window: 272000, breakdown: { lastUsageAt: ISO(NOW - 1860000) } } });
  const empty = fakeServer({ db: programStore(), sessions: [codex], ledger: { runReadPoolOp: async () => ({ calls: [] }) } });
  const deps = wiring.buildStopCompactDeps(empty.S, empty.io);
  assert.deepEqual(await deps.ctxOf(TL), { ctx: 210000, lastCallAtMs: NOW - 1860000, window: 272000, source: 'badge' });
  assert.equal(await stopCompact.runStopCompact(TL, deps), 'compacted', 'an answered empty page is not a deferral');
  assert.equal(empty.submits.length, 1);
});

test('the badge window rides the reading, and a below-25%-of-window ctx is below-threshold', async () => {
  const session = quietSession(TL, {
    _lastTokenSummary: { ctx: 180000, ctxWindow: 1000000, breakdown: { lastUsageAt: ISO(NOW - 1860000) } },
  });
  const { S, submits, diagnostics, io } = fakeServer({
    db: programStore(),
    sessions: [session],
    ledger: { runReadPoolOp: async () => ({ calls: [ledgerRow({ ctx: 180000, lastCallAtMs: NOW - 1860000 })] }) },
  });
  const deps = wiring.buildStopCompactDeps(S, io);
  assert.equal((await deps.ctxOf(TL)).window, 1000000, 'the badge window reaches the ledger reading');
  assert.equal(await stopCompact.runStopCompact(TL, deps), 'skipped');
  assert.deepEqual(submits, []);
  assert.deepEqual(diagnostics.map((entry) => entry.fields), [
    { reason: 'below-threshold', ctx: 180000, threshold: 250000, window: 1000000, ctx_source: 'ledger' },
  ]);
});

test('lastFireOf reads the newest stop-compact row and parses SQLite\'s UTC stamp', async () => {
  const calls = [];
  const rows = [{ at: '2024-01-02 03:04:05', session_id: TL, event: 'stop-compact', payload: '' }];
  const { S, io } = fakeServer({
    db: programStore(),
    sessions: [quietSession(TL)],
    ledger: { runReadPoolOp: async (op, payload, options) => { calls.push({ op, payload, options }); return { rows }; } },
  });
  const deps = wiring.buildStopCompactDeps(S, io);
  assert.deepEqual(await deps.lastFireOf(TL), { at: Date.parse('2024-01-02T03:04:05Z') });
  assert.deepEqual(calls[0], {
    op: 'listSessionDiagnostics',
    payload: { dbPath: ':memory:', sessionId: TL, event: 'stop-compact', limit: 1, hours: STOP_COMPACT.LAST_FIRE_LOOKBACK_HOURS },
    options: { timeoutMs: wiring.LEDGER_READ_TIMEOUT_MS },
  });

  // No rows (or an unusable stamp) is `null` — "no fire", never a throw.
  const none = fakeServer({ db: programStore(), sessions: [quietSession(TL)], ledger: { runReadPoolOp: async () => ({ rows: [] }) } });
  assert.equal(await wiring.buildStopCompactDeps(none.S, none.io).lastFireOf(TL), null);
  const junk = fakeServer({ db: programStore(), sessions: [quietSession(TL)], ledger: { runReadPoolOp: async () => ({ rows: [{ at: 'not-a-time' }] }) } });
  assert.equal(await wiring.buildStopCompactDeps(junk.S, junk.io).lastFireOf(TL), null);
});

// ── The in-memory ctx fallback (a Codex session has no usage-ledger row) ────────────

/** An idle-31-min Codex lane: past the 30 min floor, inside the [30,50) min warm band. */
function idle31CodexSession(overrides = {}) {
  return quietSession(TL, {
    agentType: 'codex-cli',
    cmd: 'codex',
    lastPtyActivity: NOW - 1860000,
    lastMeaningfulActivityAt: NOW - 1860000,
    ...overrides,
  });
}

test('no ledger row falls back to the in-memory ctx badge and fires a bare /compact', async () => {
  const db = programStore();
  const codex = idle31CodexSession({
    _lastTokenSummary: { ctx: 210000, window: 272000, breakdown: { lastUsageAt: ISO(NOW - 1860000) } },
  });
  const { S, submits, io } = fakeServer({ db, sessions: [codex], ledger: { runReadPoolOp: async () => ({ calls: [] }) } });
  const deps = wiring.buildStopCompactDeps(S, io);
  // The reading's own MODEL-REQUEST time is the call time (the session's PTY/lifecycle
  // stamps are activity and are no longer read as a call; see `lastModelCallAtOf`).
  assert.deepEqual(await deps.ctxOf(TL), { ctx: 210000, lastCallAtMs: NOW - 1860000, window: 272000, source: 'badge' });
  assert.equal(await stopCompact.runStopCompact(TL, deps), 'compacted');
  assert.deepEqual(submits.map((entry) => entry.text), ['/compact']); // Codex takes no focus argument
});

test('the ledger stays the FIRST source when it does have a row', async () => {
  const db = programStore();
  const codex = idle31CodexSession({
    _lastTokenSummary: { ctx: 90000, breakdown: { lastUsageAt: ISO(NOW - 1900000) } },
  });
  const { S, io } = fakeServer({ db, sessions: [codex], ledger: { runReadPoolOp: async () => ({ calls: [ledgerRow()] }) } });
  const deps = wiring.buildStopCompactDeps(S, io);
  assert.deepEqual(await deps.ctxOf(TL), { ctx: 210000, lastCallAtMs: NOW - 1860000, floorCtx: 0, window: 0, source: 'ledger' });
});

test('a reading whose own request timestamp is the anchor the warm band measures against', async () => {
  const db = programStore();
  // The last usage record is 31 min old and the session has been silent since (40 min): the badge's own
  // MODEL-REQUEST time is what the warm band is measured against (the older, PTY-shaped
  // activity stamp is no longer folded in as a call — see `lastModelCallAtOf`).
  const codex = quietSession(TL, {
    agentType: 'codex-cli',
    cmd: 'codex',
    _lastTokenSummary: { ctx: 210000, breakdown: { lastUsageAt: ISO(NOW - 1860000) } },
  });
  const { S, io } = fakeServer({ db, sessions: [codex], ledger: { runReadPoolOp: async () => null } });
  const deps = wiring.buildStopCompactDeps(S, io);
  assert.deepEqual(await deps.ctxOf(TL), { ctx: 210000, lastCallAtMs: NOW - 1860000, window: 0, source: 'badge' });
  assert.equal(await stopCompact.runStopCompact(TL, deps), 'compacted');
});

test('no cached reading skips on the existing no-context reason', async () => {
  const db = programStore();
  const { S, submits, diagnostics, io } = fakeServer({
    db,
    sessions: [idle31CodexSession()],
    ledger: { runReadPoolOp: async () => ({ calls: [] }) },
  });
  const deps = wiring.buildStopCompactDeps(S, io);
  // A session with no badge at all still answers with the typed "no reading" shape and its
  // source; the reason below is unchanged because a non-finite ctx is under every threshold.
  assert.deepEqual(await deps.ctxOf(TL), { ctx: NaN, lastCallAtMs: 0, window: 0, source: 'badge' });
  assert.equal(await stopCompact.runStopCompact(TL, deps), 'skipped');
  assert.deepEqual(submits, []);
  assert.deepEqual(
    diagnostics.filter((entry) => entry.event === 'stop-compact-skipped').map((entry) => entry.fields.reason),
    ['below-threshold'], // today's no-context reason: a 0-token reading is under the threshold
  );
});

test('viewOf resolves the program class from the store and the raw-view owner terms', () => {
  const db = programStore();
  const { S, io } = fakeServer({
    db,
    sessions: [quietSession(EM), quietSession(TL), quietSession(OWNER), quietSession('sess-invented-worker', { agentRole: 'worker' })],
    lifecycle: { [TL]: { isActiveTab: true, lastFocusedAt: NOW - 1000, hasBackgroundShell: true, providerTurnOpen: false } },
  });
  const deps = wiring.buildStopCompactDeps(S, io);
  assert.equal(deps.viewOf(EM).class, 'em');
  assert.equal(deps.viewOf(EM).programLabel, 'Invented Program');
  const tl = deps.viewOf(TL);
  assert.equal(tl.class, 'tl');
  assert.equal(tl.laneSlug, 'invented-lane');
  assert.equal(tl.laneTicketId, 'T-INVENTED');
  assert.equal(tl.isActiveTab, true); // the raw view, read before evaluateManualPark zeroes it
  assert.equal(tl.hasBackgroundShell, true);
  assert.equal(tl.agent, 'claude-code');
  assert.deepEqual([deps.viewOf(OWNER).class, deps.viewOf(OWNER).classReason], ['owner', null]);
  assert.deepEqual([deps.viewOf('sess-invented-worker').classReason], ['worker']);
  assert.equal(deps.viewOf('sess-invented-missing'), null);
});

// ── classOf's four skip cases and the new owner class ───────────────────────────
//
// Owner ruling: a session with NO
// program_members row is the owner's own tab and is an ELIGIBLE `owner`; the three cases that used to
// answer `owner-tab` — an unreadable program store, a malformed membership row, and a ticketed TL
// whose lane is missing — are NOT owner tabs and now report `class-unknown`. Workers and ended lanes
// keep their own reasons; em and tl are unchanged.

test('no member row is `owner`; an unreadable store is `class-unknown`', () => {
  const db = programStore();
  const { S, io } = fakeServer({
    db,
    sessions: [quietSession(EM), quietSession(TL), quietSession(OWNER), quietSession('sess-invented-worker', { agentRole: 'worker' })],
  });
  const deps = wiring.buildStopCompactDeps(S, io);
  // No program_members row -> the owner's own tab, now an eligible class.
  assert.deepEqual([deps.viewOf(OWNER).class, deps.viewOf(OWNER).classReason], ['owner', null]);
  // EM and TL unchanged.
  assert.deepEqual([deps.viewOf(EM).class, deps.viewOf(EM).classReason], ['em', null]);
  assert.deepEqual([deps.viewOf(TL).class, deps.viewOf(TL).classReason], ['tl', null]);
  // A worker keeps its own reason (never an owner tab).
  assert.deepEqual([deps.viewOf('sess-invented-worker').class, deps.viewOf('sess-invented-worker').classReason], [null, 'worker']);

  // An unreadable program store is `class-unknown`, NOT `owner-tab`.
  const noDb = fakeServer({ db: null, sessions: [quietSession(OWNER)] });
  const noDbDeps = wiring.buildStopCompactDeps(noDb.S, noDb.io);
  assert.deepEqual([noDbDeps.viewOf(OWNER).class, noDbDeps.viewOf(OWNER).classReason], [null, 'class-unknown']);
});

test('a malformed membership row or a missing lane is `class-unknown`; an ended lane keeps its reason', () => {
  // A malformed membership row: a `tl` with no ticket id (the schema allows a null ticket_id, and the
  // role CHECK only admits 'em'/'tl', so this is the malformed shape classOf must refuse).
  const malformedDb = programStore();
  malformedDb.prepare('INSERT INTO program_members (ctm_session_id, program_id, role, ticket_id, joined_at) VALUES (?,?,?,?,?)')
    .run('sess-invented-malformed', 'prog-invented', 'tl', null, ISO(NOW));
  const malformed = fakeServer({ db: malformedDb, sessions: [quietSession('sess-invented-malformed')] });
  const malformedDeps = wiring.buildStopCompactDeps(malformed.S, malformed.io);
  assert.deepEqual(
    [malformedDeps.viewOf('sess-invented-malformed').class, malformedDeps.viewOf('sess-invented-malformed').classReason],
    [null, 'class-unknown'],
  );

  // A ticketed TL whose lane row is missing.
  const noLaneDb = programStore();
  noLaneDb.prepare('INSERT INTO program_members (ctm_session_id, program_id, role, ticket_id, joined_at) VALUES (?,?,?,?,?)')
    .run('sess-invented-nolane', 'prog-invented', 'tl', 'T-MISSING', ISO(NOW));
  const noLane = fakeServer({ db: noLaneDb, sessions: [quietSession('sess-invented-nolane')] });
  const noLaneDeps = wiring.buildStopCompactDeps(noLane.S, noLane.io);
  assert.deepEqual(
    [noLaneDeps.viewOf('sess-invented-nolane').class, noLaneDeps.viewOf('sess-invented-nolane').classReason],
    [null, 'class-unknown'],
  );

  // An ended lane keeps its own reason.
  const ended = fakeServer({ db: programStore({ laneEnded: true }), sessions: [quietSession(TL)] });
  const endedDeps = wiring.buildStopCompactDeps(ended.S, ended.io);
  assert.deepEqual([endedDeps.viewOf(TL).class, endedDeps.viewOf(TL).classReason], [null, 'ended-lane']);
});

test('an ended lane is excluded, never compacted', async () => {
  const db = programStore({ laneEnded: true });
  const { S, io } = fakeServer({ db, sessions: [quietSession(TL)], ledger: { runReadPoolOp: async () => ({ calls: [ledgerRow()] }) } });
  const deps = wiring.buildStopCompactDeps(S, io);
  assert.deepEqual([deps.viewOf(TL).class, deps.viewOf(TL).classReason], [null, 'ended-lane']);
  assert.equal(await stopCompact.runStopCompact(TL, deps), 'skipped');
});

test('the wiring reads the owner hold and the open draft from the one hold instance', async () => {
  const db = programStore();
  const held = fakeServer({ db, sessions: [quietSession(TL)], ownerHold: { at: NOW }, ledger: { runReadPoolOp: async () => ({ calls: [ledgerRow()] }) } });
  assert.equal(await stopCompact.runStopCompact(TL, wiring.buildStopCompactDeps(held.S, held.io)), 'skipped');
  assert.deepEqual(held.submits, []);
  const drafting = fakeServer({ db, sessions: [quietSession(TL)], draftOpen: true, ledger: { runReadPoolOp: async () => ({ calls: [ledgerRow()] }) } });
  assert.equal(await stopCompact.runStopCompact(TL, wiring.buildStopCompactDeps(drafting.S, drafting.io)), 'skipped');
  assert.deepEqual(drafting.submits, []);
});

test('a compaction recorded after the last call skips through the wiring', async () => {
  const db = programStore();
  const { S, io } = fakeServer({ db, sessions: [quietSession(TL)], ledger: { runReadPoolOp: async () => ({ calls: [ledgerRow()] }) } });
  const deps = wiring.buildStopCompactDeps(S, io);
  const noted = require('../lib/program/park');
  noted._resetForTests();
  noted.noteCompaction({ ctmSessionId: TL, at: NOW - 1800000, postTokens: 30000, trigger: 'manual' });
  try {
    assert.equal(await stopCompact.runStopCompact(TL, deps), 'skipped');
    assert.equal((await deps.lastCompactionOf(TL)).postTokens, 30000);
  } finally { noted._resetForTests(); }
});

// ── The wiring half of the loop fix — a badge-derived compaction survives a restart ────────
//
// The loop: `park._compactions` is IN-MEMORY, so a fresh primary has no note and goes blind — it
// re-fires the idle EM shortly after a restart. C answers from the session badge
// (lib/program/park-wiring.js#compactionFromBadge), which the heartbeat batch (re)derives from the
// PERSISTED `context_compacted` events.

test('a badge-derived compaction holds when park._compactions is empty', async () => {
  const parkModule = require('../lib/program/park');
  parkModule._resetForTests();
  try {
    const t = NOW - 660000; // 11 min idle: Codex's own band; a fresh primary holds NO in-process note
    const session = quietSession(EM, {
      agentType: 'codex-cli', cmd: 'codex',
      _lastTokenSummary: {
        ctx: 145000, window: 272000,
        breakdown: { lastUsageAt: ISO(t) },
        compactBoundary: { trigger: 'provider', preTokens: 0, postTokens: 145000, at: t, source: 'codex-token-count' },
      },
    });
    const { S, submits, diagnostics, io } = fakeServer({
      db: programStore(),
      sessions: [session],
      // The ledger's newest row IS the compaction's own call: the same whole second, ctx = the
      // compacted size (the post-compaction token_count equals the session's true size).
      ledger: { runReadPoolOp: async () => ({ calls: [ledgerRow({ ctx: 145000, lastCallAtMs: t })] }) },
    });
    const deps = wiring.buildStopCompactDeps(S, io);
    assert.equal(parkModule.lastNotedCompaction(EM), null, 'a restart emptied the in-process map');
    assert.deepEqual(await deps.lastCompactionOf(EM), { at: t, postTokens: 145000, preTokens: 0, trigger: 'provider' });
    assert.equal(await stopCompact.runStopCompact(EM, deps), 'skipped');
    assert.deepEqual(submits, [], 'a restart must not resurrect the re-fire loop');
    assert.deepEqual(
      diagnostics.filter((entry) => entry.event === 'stop-compact-skipped').map((entry) => entry.fields),
      [{ reason: 'already-compacted', floor: 145000, floor_source: 'observed-compaction' }],
    );
  } finally { parkModule._resetForTests(); }
});

test('a stale badge compaction never skips a session that grew — it fires', async () => {
  const parkModule = require('../lib/program/park');
  parkModule._resetForTests();
  try {
    const compactedAt = NOW - 45 * 60000;       // the compaction the badge still names …
    const laterCall = compactedAt + 20 * 60000; // … and a REAL call 20 min after it (25 min idle)
    const session = quietSession(EM, {
      agentType: 'codex-cli', cmd: 'codex',
      _lastTokenSummary: {
        ctx: 135000, window: 272000,
        breakdown: { lastUsageAt: ISO(laterCall) },
        compactBoundary: { trigger: 'provider', preTokens: 0, postTokens: 40000, at: compactedAt, source: 'codex-token-count' },
      },
    });
    const { S, submits, diagnostics, io } = fakeServer({
      db: programStore(),
      sessions: [session],
      ledger: { runReadPoolOp: async () => ({ calls: [ledgerRow({ ctx: 135000, lastCallAtMs: laterCall })] }) },
    });
    const deps = wiring.buildStopCompactDeps(S, io);
    assert.deepEqual(await deps.lastCompactionOf(EM), { at: compactedAt, postTokens: 40000, preTokens: 0, trigger: 'provider' });
    assert.equal(await stopCompact.runStopCompact(EM, deps), 'compacted');
    assert.equal(submits.length, 1);
    assert.equal(submits[0].text, '/compact');
    const fields = diagnostics.find((entry) => entry.event === 'stop-compact').fields;
    assert.equal(fields.floor, 40000);
    assert.equal(fields.gain, 95000); // 135,000 − 40,000 ≥ MIN_GAIN_TOKENS
    assert.equal(fields.floor_source, 'observed-compaction');
  } finally { parkModule._resetForTests(); }
});

test('lastCompactionOf is null unless the badge actually carries a DATED boundary', async () => {
  const parkModule = require('../lib/program/park');
  parkModule._resetForTests();
  try {
    const db = programStore();
    const sessions = [
      quietSession('sess-invented-nobadge'), // no badge at all
      quietSession('sess-invented-noboundary', { _lastTokenSummary: { ctx: 145000, breakdown: { lastUsageAt: ISO(NOW - 600000) } } }),
      quietSession('sess-invented-notime', { _lastTokenSummary: { ctx: 145000, compactBoundary: { trigger: 'provider', postTokens: 50000 } } }),
      // A boundary with no `at` of its own still resolves its time from the badge's request time.
      quietSession('sess-invented-noat', { _lastTokenSummary: { ctx: 145000, breakdown: { lastUsageAt: ISO(NOW - 600000) }, compactBoundary: { trigger: 'provider', postTokens: 50000, preTokens: 10000 } } }),
    ];
    const { S, io } = fakeServer({ db, sessions, ledger: { runReadPoolOp: async () => null } });
    const deps = wiring.buildStopCompactDeps(S, io);
    assert.equal(await deps.lastCompactionOf('sess-invented-nobadge'), null, 'no badge → null');
    assert.equal(await deps.lastCompactionOf('sess-invented-noboundary'), null, 'no compactBoundary → null');
    assert.equal(await deps.lastCompactionOf('sess-invented-notime'), null, 'no boundary time and no badge time → null');
    assert.equal(await deps.lastCompactionOf('sess-invented-missing'), null, 'no session → null');
    assert.deepEqual(await deps.lastCompactionOf('sess-invented-noat'),
      { at: NOW - 600000, postTokens: 50000, preTokens: 10000, trigger: 'provider' }, 'boundary with no `at` borrows the badge request time');
  } finally { parkModule._resetForTests(); }
});

// ── PRODUCTION-shaped badge, i.e. the new durable fallback ──────────────────────────────────────
//
// The test above hands the badge a `compactBoundary` — the shape CTM holds only while the compaction's
// own `token_count` is still the NEWEST reading. Production reads differently: the post-compaction
// `token_count` landed, then an ordinary turn arrived, so `compactBoundary` is null
// (lib/session-token-usage.js:734) while the recorded `context_compacted` row is still on disk.
// Before the fallback, that badge answered null → the codex prior 75,000 → a freed-nothing re-fire. The durable
// fallback (lib/program/park-wiring.js#persistedCompactionOf, op `readLatestCompactionEvent`) reads the
// row itself and holds across the restart AND the later turn.

test('a production-shaped badge (no compactBoundary) holds off the recorded row', async () => {
  const parkModule = require('../lib/program/park');
  parkModule._resetForTests();
  try {
    const t = NOW - 660000; // 11 min idle: Codex's own band; a fresh primary holds NO in-process note
    const session = quietSession(EM, {
      agentType: 'codex-cli', cmd: 'codex',
      // The NEWEST reading is an ordinary turn — no `compactBoundary`, exactly the post-compaction-turn shape.
      _lastTokenSummary: { ctx: 145000, window: 272000, breakdown: { lastUsageAt: ISO(t) } },
    });
    const { S, submits, diagnostics, io } = fakeServer({
      db: programStore(),
      sessions: [session],
      ledger: { runReadPoolOp: async (op) => {
        if (op === 'readLatestCompactionEvent') return { at: t, postTokens: 145000 };
        // The ledger's newest row IS the compaction's own call: the same whole second, ctx = the
        // compacted size (the post-compaction token_count equals the session's true size).
        return { calls: [{ input: 145000, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, ts: t }] };
      } },
    });
    const deps = wiring.buildStopCompactDeps(S, io);
    assert.equal(parkModule.lastNotedCompaction(EM), null, 'a restart emptied the in-process map');
    // The durable source answers with the row's own ms timestamp and its post-tokens.
    assert.deepEqual(await deps.lastCompactionOf(EM), { at: t, postTokens: 145000, source: 'runtime-event' });
    assert.equal(await stopCompact.runStopCompact(EM, deps), 'skipped');
    assert.deepEqual(submits, [], 'the durable row must hold across the restart AND the later turn');
    assert.deepEqual(
      diagnostics.filter((entry) => entry.event === 'stop-compact-skipped').map((entry) => entry.fields),
      [{ reason: 'already-compacted', floor: 145000, floor_source: 'observed-compaction' }],
    );
  } finally { parkModule._resetForTests(); }
});

test('a Codex lane in the wiring fires with a bare /compact', async () => {
  const db = programStore();
  const codex = quietSession(TL, { agentType: 'codex-cli', cmd: 'codex' });
  const { S, submits, io } = fakeServer({ db, sessions: [codex], ledger: { runReadPoolOp: async () => ({ calls: [ledgerRow()] }) } });
  assert.equal(await stopCompact.runStopCompact(TL, wiring.buildStopCompactDeps(S, io)), 'compacted');
  assert.equal(submits[0].text, '/compact');
});

test('the sweep reports the fire through the caller\'s recorder', async () => {
  const db = programStore();
  const { S, diagnostics, io } = fakeServer({ db, sessions: [quietSession(TL)], ledger: { runReadPoolOp: async () => ({ calls: [ledgerRow()] }) } });
  const before = Date.now();
  // This test is about the sweep telemetry row, not the gain gate, so the gate is off here.
  await stopCompact.runStopCompactSweep({ trigger: 'sweep', gainGate: false, ...wiring.buildStopCompactDeps(S, io) });
  const after = Date.now();
  const fired = diagnostics.filter((entry) => entry.event === 'stop-compact');
  assert.equal(fired.length, 1);
  assert.equal(fired[0].id, TL);
  // `idle_ms` is read against the real clock during the sweep, so it lies between the two clock reads
  // bracketing it (NOW is module-load time; on a loaded host earlier tests push the clock past +1 s).
  assert.deepEqual(Object.keys(fired[0].fields).sort(),
    ['agent', 'bg_count', 'class', 'ctx', 'ctx_source', 'idle_ms', 'mode', 'threshold', 'window']);
  assert.equal(fired[0].fields.agent, 'claude');
  assert.equal(fired[0].fields.class, 'tl');
  assert.equal(fired[0].fields.ctx, 210000);
  assert.equal(fired[0].fields.bg_count, 0);
  assert.equal(fired[0].fields.mode, 'sweep');
  // The fire row names its reading's provenance and the numbers behind the threshold.
  assert.equal(fired[0].fields.ctx_source, 'ledger');
  assert.equal(fired[0].fields.threshold, 120000);
  assert.equal(fired[0].fields.window, 0);
  const idle = fired[0].fields.idle_ms;
  assert.ok(idle >= before - (NOW - 1860000) && idle <= after - (NOW - 1860000), `idle_ms was ${idle}, sweep ran ${before - NOW}..${after - NOW} ms after NOW`);
});

// ── the Stop-hook caller ────────────────────────────────────────────────────────────────────────

test('maybeStopCompact is a no-op when the reader set is not wired', async () => {
  ingress.configure({ recordSessionDiagnostic: () => {} });
  assert.equal(ingress.maybeStopCompact({ ctm_id: TL }, null), undefined);
});

test('the Stop hook passes a numeric stopAtMs and never fires on its own', async () => {
  const db = programStore();
  const { S, submits, diagnostics, io } = fakeServer({ db, sessions: [quietSession(TL)], ledger: { runReadPoolOp: async () => ({ calls: [ledgerRow()] }) } });
  const deps = wiring.buildStopCompactDeps(S, io);
  ingress.configure({
    programPark: { stopCompact: { ...deps, recordDiagnostic: undefined } },
    recordSessionDiagnostic: (id, event, fields) => diagnostics.push({ id, event, fields }),
  });
  try {
    // A stale Stop is not a stop at all — nothing at all happens.
    ingress.maybeStopCompact({ ctm_id: TL }, { stale: true });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(submits, []);

    // The Stop is itself a model call, so the idle band is measured from the receipt and can
    // never pass. The SAME reader set on the sweep path fires (checked below), which is what makes the
    // difference the Stop time and not the fixture.
    ingress.maybeStopCompact({ ctm_id: TL }, { stale: false });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(submits, [], 'removed the stop-mode fire: the Stop only records too-soon');
    assert.deepEqual(diagnostics.filter((entry) => entry.event === 'stop-compact-skipped').map((entry) => entry.fields.reason),
      ['too-soon']);

    // Two Stops in a row are ONE episode (the key is the last model call, never the Stop time).
    ingress.maybeStopCompact({ ctm_id: TL }, { stale: false });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(diagnostics.filter((entry) => entry.event === 'stop-compact-skipped').map((entry) => entry.fields.reason),
      ['too-soon']);
  } finally { ingress.configure({}); }

  // The same session, the same readers, the sweep path: it fires. The Stop path differs only in the
  // Stop receipt time.
  const sweep = fakeServer({ db: programStore(), sessions: [quietSession(TL)], ledger: { runReadPoolOp: async () => ({ calls: [ledgerRow()] }) } });
  const sweepDeps = wiring.buildStopCompactDeps(sweep.S, sweep.io);
  assert.equal(await stopCompact.runStopCompact(TL, { ...sweepDeps, trigger: 'sweep' }), 'compacted');
  assert.equal(sweep.submits.length, 1);

  // Pinned at the source: the Stop hook is the ONE place the receipt time is added, and it is the
  // wall clock (a number), never a client-supplied value.
  const source = require('node:fs').readFileSync(require.resolve('../lib/api/ingress.js'), 'utf8');
  assert.match(source, /trigger: 'stop', stopAtMs: Date\.now\(\)/);
});

test('the throttle constant is the sweep\'s own (60 s)', () => {
  assert.equal(STOP_COMPACT.SWEEP_THROTTLE_MS, 60000);
});

//
// With invented ids: the newest usage-ledger row is 46 min old — INSIDE the
// [30, 50) min warm band, so the unguarded rule compacts it — while the ledger has NOT consumed the
// session's transcript (`freshness.behind: true`, the watermark/stat comparison the ingest predicate
// makes). A `/compact` injected at the end of a LIVE turn would leave newer calls still unread, so
// a reading the ledger has not caught up with is not a reading: both callers
// (the sweep and the Stop hook) submit nothing and record `ledger-behind`. The reverse is the mirror: the
// SAME fixture without `behind` still compacts — the guard defers, it never blanket-blocks.

/** A stale ledger reading: 46 min old (the band) with the ledger's own freshness verdict. */
function staleLedgerAnswer({ behind = true } = {}) {
  const page = { calls: [ledgerRow({ ctx: 300000, lastCallAtMs: NOW - 2760000 })] };
  if (behind) page.freshness = { behind: true, lag_bytes: 1400000, files: 1 };
  return page;
}

test('ctxOf carries the ledger\'s freshness verdict and asks the op for it', async () => {
  const calls = [];
  const { S, io } = fakeServer({
    db: programStore(),
    sessions: [quietSession(TL)],
    ledger: { runReadPoolOp: async (op, payload, options) => { calls.push({ op, payload, options }); return staleLedgerAnswer(); } },
  });
  const deps = wiring.buildStopCompactDeps(S, io);
  assert.deepEqual(await deps.ctxOf(TL),
    { ctx: 300000, lastCallAtMs: NOW - 2760000, floorCtx: 0, window: 0, source: 'ledger', behind: true });
  assert.deepEqual(calls[0].payload,
    { dbPath: ':memory:', ctmSessionId: TL, limit: STOP_COMPACT.FLOOR_WINDOW_CALLS, scopeRoles: ['self'], leadOnly: true, withFreshness: true });
});

test('the sweep submits nothing and records `ledger-behind` for a stale ledger reading', async () => {
  const db = programStore();
  const { S, submits, diagnostics, io } = fakeServer({
    db,
    sessions: [quietSession(TL)],
    ledger: { runReadPoolOp: async () => staleLedgerAnswer() },
  });
  const summary = await stopCompact.runStopCompactSweep({ trigger: 'sweep', ...wiring.buildStopCompactDeps(S, io) });
  assert.deepEqual(summary.compacted, [], 'the 46 min old reading is not evidence of idleness');
  assert.equal(summary.skipped, 1);
  assert.deepEqual(submits, [], 'no /compact mid-turn');
  assert.deepEqual(diagnostics.filter((entry) => entry.event === 'stop-compact-skipped').map((entry) => entry.fields.reason),
    ['ledger-behind']);
});

test('the Stop trigger skips the same stale reading and submits nothing', async () => {
  const db = programStore();
  const { S, submits, io } = fakeServer({
    db,
    sessions: [quietSession(TL)],
    ledger: { runReadPoolOp: async () => staleLedgerAnswer() },
  });
  ingress.configure({ programPark: { stopCompact: wiring.buildStopCompactDeps(S, io) }, recordSessionDiagnostic: () => {} });
  try {
    ingress.maybeStopCompact({ ctm_id: TL }, { stale: false });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(submits, []);
  } finally { ingress.configure({}); }
});

test('the same fixture WITHOUT `behind` still compacts (the guard is not a blanket block)', async () => {
  const db = programStore();
  const { S, submits, diagnostics, io } = fakeServer({
    db,
    sessions: [quietSession(TL)],
    ledger: { runReadPoolOp: async () => staleLedgerAnswer({ behind: false }) },
  });
  const deps = wiring.buildStopCompactDeps(S, io);
  assert.deepEqual(await deps.ctxOf(TL), { ctx: 300000, lastCallAtMs: NOW - 2760000, floorCtx: 0, window: 0, source: 'ledger' });
  assert.equal(await stopCompact.runStopCompact(TL, deps), 'compacted');
  assert.match(submits[0].text, /^\/compact Focus: lane /);
  assert.deepEqual(diagnostics.map((entry) => entry.event), ['stop-compact']);
});

// ── The gain gate through the production reader set ──────────────────────────────
//
// One read-pool call (limit FLOOR_WINDOW_CALLS) serves both ctx and the floor, and a
// `low-yield` fire becomes a skip whose telemetry row carries the floor; a real fire carries floor+gain.

/** A usage-ledger row off one ctx (input carries the whole amount; the four columns sum to it). */
const ctxRow = (ctx, ts) => ({ input: ctx, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, ts });

test('ctxOf asks for FLOOR_WINDOW_CALLS and returns the floor from the same page', async () => {
  const calls = [];
  // newest-first: 120,000 today, a 120,000 → 91,000 compaction drop older, then 120,000 before it.
  const page = { calls: [ctxRow(120000, NOW - 1860000), ctxRow(91000, NOW - 5460000), ctxRow(120000, NOW - 9060000)] };
  const { S, io } = fakeServer({
    db: programStore(),
    sessions: [quietSession(TL)],
    ledger: { runReadPoolOp: async (op, payload) => { calls.push({ op, payload }); return page; } },
  });
  const deps = wiring.buildStopCompactDeps(S, io);
  const reading = await deps.ctxOf(TL);
  assert.equal(calls.length, 1, 'exactly one read-pool call per decision');
  assert.equal(calls[0].payload.limit, STOP_COMPACT.FLOOR_WINDOW_CALLS);
  assert.equal(calls[0].payload.limit, 64);
  assert.deepEqual(reading, { ctx: 120000, lastCallAtMs: NOW - 1860000, floorCtx: 91000, window: 0, source: 'ledger' });

  // 120,000 − 91,000 = 29,000 < 40,000 → low-yield, and the row carries {reason, agent, ctx, floor}.
  const { S: S2, submits, diagnostics, io: io2 } = fakeServer({
    db: programStore(),
    sessions: [quietSession(TL)],
    ledger: { runReadPoolOp: async () => page },
  });
  const deps2 = { ...wiring.buildStopCompactDeps(S2, io2), gainGate: true };
  assert.equal(await stopCompact.runStopCompact(TL, deps2), 'skipped');
  assert.deepEqual(submits, []);
  assert.deepEqual(
    diagnostics.filter((entry) => entry.event === 'stop-compact-skipped').map((entry) => entry.fields),
    [{ reason: 'low-yield', agent: 'claude', ctx: 120000, floor: 91000, floor_source: 'ledger-drop' }],
  );

  // A fire: ctx 210,000 over the same 91,000 floor (gain 119,000) → the event gains floor and gain.
  const firePage = { calls: [ctxRow(210000, NOW - 1860000), ctxRow(91000, NOW - 5460000), ctxRow(120000, NOW - 9060000)] };
  const fired = fakeServer({
    db: programStore(),
    sessions: [quietSession(TL)],
    ledger: { runReadPoolOp: async () => firePage },
  });
  const firedDeps = { ...wiring.buildStopCompactDeps(fired.S, fired.io), gainGate: true };
  assert.equal(await stopCompact.runStopCompact(TL, firedDeps), 'compacted');
  const eventFields = fired.diagnostics.find((entry) => entry.event === 'stop-compact').fields;
  assert.equal(eventFields.floor, 91000);
  assert.equal(eventFields.gain, 119000);
  assert.ok(Number.isInteger(eventFields.floor) && Number.isInteger(eventFields.gain));
});

// ── The TIMER caller reaches the
//    read pool through 06-run-ctm — the module that owns it — never a bare server-state property ────
//
// `_runLifecycleSweep` builds the stop-compact reader set ONCE and caches it on `S._stopCompactDeps`;
// its `runReadPoolOp` must be `runCtm._runReadPoolOp`, exactly as every sibling caller in server/init
// reaches the pool. Before it read a `S._runReadPoolOp` property that nothing ever assigns
// (server/state.js is an empty Object.create(null); server/init/14.js:842 assigns the op into the
// sessions-API config object, not onto S), so the read silently died as a TypeError and the sweep fell
// back to the in-memory badge. This drives the REAL exported sweep, so the production wiring — not a
// hand-built reader set — is what the assertion sees.

/** The server-state surface ONE sweep pass needs. The stop-compact pass runs before the first `await`;
 *  the stages after it (resource sampling, the park projection) are stubbed so the pass settles. */
function sweepServerState(db, sessions) {
  return {
    sessions: new Map(sessions.map((session) => [session.id, session])),
    getSession: (id) => sessions.find((session) => session.id === id) || null,
    dbModule: { getDbPath: () => ':memory:', getDomainDb: () => db },
    normalizeAgentType: (t) => (typeof t === 'string' ? t.toLowerCase() : ''),
    detectAgentType: () => '',
    isWorkerSessionObj: (s) => !!s && s.agentRole === 'worker',
    _statusLedgerFor: () => ({ providerTurnView: () => null, lastAgentEvidenceAt: 0, lastAgentOutputAt: 0 }),
    _statusLedgerVerdict: () => ({ status: 'running', reason: 'background:terminal', turnOpen: false }),
    _sessionLifecycleView: () => ({ isActiveTab: false, lastFocusedAt: 0, hasBackgroundShell: true, backgroundCount: 1, providerTurnOpen: false }),
    ownerHold: { get: () => null, draftOpen: () => false },
    remoteSessionsApi: { _sendRemoteTerminalSubmission: () => ({ ok: true }) },
    errorSink: { report: () => {} },
    _driftPending: new Set(),
    _leadPolicyDriftLastAt: Date.now(), // skip the 5-min drift pass — it is not under test here
    _sessionResourceSampler: { due: () => false, snapshot: {} },
    wss: { clients: [] },
    _lifecycleConfig: {},
    _lifecyclePressure: { level: 'normal' },
    _lifecycleMemoryBudget: { observe: () => ({ actionable: false }) },
    automaticParkSweepPolicy: () => ({ config: {}, pressureMode: null, warnPark: false }),
    computeParkSweepMaxParks: () => ({ maxParks: 0 }),
    appendParkRecord: () => {},
    selectParkVictim: () => null,
    evaluatePark: () => ({ eligible: false }),
    _lifecycleDiagnostics: { recordShadow: () => {} },
    _lifecycleVisibilityGrace: new Map(),
    idleNotifyState: new Map(),
    autoApprovalBuffers: new Map(),
    _sessionDiagnosticCoalescer: { record: () => true }, // absorb the sweep's stop-compact telemetry row
    sessionPark: { parkSession: async () => ({ ok: true }) },
    _parkRefusalLog: { prune: () => {} },
    _stopCompactLastAt: 0, // defeat the 60 s throttle so this pass actually builds the deps
  };
}

test('the stop-compact sweep reaches the ledger read through runCtm._runReadPoolOp', async () => {
  const db = programStore();
  const S = serverState; // the split part reads the server-state singleton at call time
  const fields = sweepServerState(db, [quietSession(TL)]);
  const calls = [];
  let releaseRead;
  const readSeen = new Promise((resolve) => { releaseRead = resolve; });

  const origRunReadPoolOp = runCtm._runReadPoolOp;
  const origBroadcast = recordLifecycle._broadcastLifecyclePressureStatus;
  runCtm._runReadPoolOp = (op, payload, options) => {
    calls.push({ op, payload, options });
    releaseRead();
    return Promise.resolve({ calls: [ledgerRow()] });
  };
  // Everything AFTER the stop-compact pass needs a fully-live server; stub the one collaborator that
  // would otherwise walk the whole park projection so this pass settles instead of rejecting.
  recordLifecycle._broadcastLifecyclePressureStatus = () => ({});

  Object.assign(S, fields);
  delete S._stopCompactDeps; // never let a cached reader set from another test leak in
  try {
    const swept = stateSync._runLifecycleSweep();
    await readSeen;
    await swept;
    await new Promise((resolve) => setImmediate(resolve)); // let the fire-and-forget pass settle

    // The pass reads TWO things off the one seam: the usage ledger (`ctxOf`) and the session's last
    // recorded compaction (`persistedCompactionOf`). Count the ledger read, not every pooled op.
    const ledgerReads = calls.filter((c) => c.op === 'readUsageLedgerCalls');
    assert.equal(ledgerReads.length, 1, 'exactly one usage-ledger read');
    assert.equal(ledgerReads[0].payload.ctmSessionId, TL, 'the read is scoped to the session the sweep enumerated');
    assert.equal(ledgerReads[0].payload.dbPath, ':memory:');
    assert.equal(calls.filter((c) => c.op === 'readLatestCompactionEvent').length, 1,
      'the compaction read rides the same seam');
  } finally {
    runCtm._runReadPoolOp = origRunReadPoolOp;
    recordLifecycle._broadcastLifecyclePressureStatus = origBroadcast;
    for (const key of Object.keys(fields)) delete S[key];
    delete S._stopCompactDeps;
  }
});

//
// The single fix under test: `lastCompactionOf` gains a LAST-RESORT durable source — the session's
// newest `ctm_runtime_events` row of type `context_compacted` with a positive `post_tokens`, read
// through the read pool (op `readLatestCompactionEvent`). Both in-memory sources are empty after a
// restart (`park._compactions`) and the badge is cleared by the next normal turn
// (lib/session-token-usage.js:734), so this recorded row is what makes the observed floor survive
// BOTH. The agent prior applies only when nothing at all is recorded.

/** Dispatcher for the two read-pool ops one decision makes: the ledger page, and the recorded row. */
function poolWith({ ctx = 210000, lastCallAtMs = NOW - 1860000, compaction = null } = {}) {
  return async (op) => {
    if (op === 'readLatestCompactionEvent') return compaction;
    return { calls: [ctxRow(ctx, lastCallAtMs)] };
  };
}

test('replay: a recorded compaction survives a restart AND a later turn', async () => {
  const parkModule = require('../lib/program/park');
  parkModule._resetForTests();
  try {
    // A recorded compaction sets the floor; a normal turn then moves the newest badge reading to a
    // little under that post-compaction size, so ctx − floor stays a low yield and the sweep skips.
    const compactedAt = NOW - 40 * 60000;
    const lastCall = NOW - 11 * 60000; // past CODEX_MIN_IDLE_MS (10 min), inside MAX_IDLE_MS
    const session = quietSession(EM, {
      agentType: 'codex-cli', cmd: 'codex',
      lastPtyActivity: lastCall, lastMeaningfulActivityAt: lastCall,
      // A normal turn: the badge carries a context and a request time but NO `compactBoundary`.
      _lastTokenSummary: { ctx: 130000, window: 272000, breakdown: { lastUsageAt: ISO(lastCall) } },
    });
    const { S, submits, diagnostics, io } = fakeServer({
      db: programStore(),
      sessions: [session],
      ledger: { runReadPoolOp: poolWith({ ctx: 130000, lastCallAtMs: lastCall, compaction: { at: compactedAt, postTokens: 140000 } }) },
    });
    const deps = wiring.buildStopCompactDeps(S, io);
    // The timeline: the compaction was recorded in-process …
    parkModule.noteCompaction({ ctmSessionId: EM, at: compactedAt, postTokens: 140000, trigger: 'manual' });
    // … and the primary restarted: the in-process note is gone and the badge holds no boundary.
    parkModule._resetForTests();
    assert.equal(parkModule.lastNotedCompaction(EM), null, 'a restart emptied the in-process map');

    const summary = await stopCompact.runStopCompactSweep({ trigger: 'sweep', ...deps });
    assert.deepEqual(summary, { asked: 1, compacted: [], skipped: 1, none: 0 },
      'a restart must not resurrect the re-fire loop');
    assert.deepEqual(submits, [], 'no /compact fired with a freed-nothing gain');
    assert.deepEqual(
      diagnostics.filter((entry) => entry.event === 'stop-compact-skipped').map((entry) => entry.fields),
      [{ reason: 'low-yield', agent: 'codex', ctx: 130000, floor: 140000, floor_source: 'observed-compaction' }],
    );
  } finally { parkModule._resetForTests(); }
});

test('with no note and no badge the recorded row alone holds the floor', async () => {
  const parkModule = require('../lib/program/park');
  parkModule._resetForTests();
  try {
    const compactedAt = NOW - 40 * 60000;
    const lastCall = NOW - 11 * 60000;
    const session = quietSession(EM, {
      agentType: 'codex-cli', cmd: 'codex',
      lastPtyActivity: lastCall, lastMeaningfulActivityAt: lastCall,
      _lastTokenSummary: { ctx: 130000, window: 272000, breakdown: { lastUsageAt: ISO(lastCall) } },
    });
    const { S, submits, diagnostics, io } = fakeServer({
      db: programStore(),
      sessions: [session],
      ledger: { runReadPoolOp: poolWith({ ctx: 130000, lastCallAtMs: lastCall, compaction: { at: compactedAt, postTokens: 140000 } }) },
    });
    const deps = wiring.buildStopCompactDeps(S, io);
    assert.equal(parkModule.lastNotedCompaction(EM), null, 'no in-process note');
    assert.deepEqual(await deps.lastCompactionOf(EM), { at: compactedAt, postTokens: 140000, source: 'runtime-event' });
    assert.deepEqual(await stopCompact.runStopCompactSweep({ trigger: 'sweep', ...deps }),
      { asked: 1, compacted: [], skipped: 1, none: 0 });
    assert.deepEqual(submits, []);
    assert.deepEqual(
      diagnostics.filter((entry) => entry.event === 'stop-compact-skipped').map((entry) => entry.fields),
      [{ reason: 'low-yield', agent: 'codex', ctx: 130000, floor: 140000, floor_source: 'observed-compaction' }],
    );
  } finally { parkModule._resetForTests(); }
});

test('with nothing recorded anywhere the agent prior is still the floor', async () => {
  const parkModule = require('../lib/program/park');
  parkModule._resetForTests();
  try {
    const lastCall = NOW - 11 * 60000;
    const session = quietSession(EM, {
      agentType: 'codex-cli', cmd: 'codex',
      lastPtyActivity: lastCall, lastMeaningfulActivityAt: lastCall,
      _lastTokenSummary: { ctx: 200000, window: 272000, breakdown: { lastUsageAt: ISO(lastCall) } },
    });
    const { S, submits, diagnostics, io } = fakeServer({
      db: programStore(),
      sessions: [session],
      ledger: { runReadPoolOp: poolWith({ ctx: 200000, lastCallAtMs: lastCall, compaction: null }) },
    });
    const deps = wiring.buildStopCompactDeps(S, io);
    assert.equal(await deps.lastCompactionOf(EM), null, 'no recorded row → null, never 0');
    assert.equal(await stopCompact.runStopCompact(EM, deps), 'compacted');
    assert.equal(submits.length, 1);
    assert.equal(submits[0].text, '/compact');
    const fields = diagnostics.find((entry) => entry.event === 'stop-compact').fields;
    assert.equal(fields.ctx, 200000);
    assert.equal(fields.floor, 75000);
    assert.equal(fields.gain, 125000); // 200,000 − 75,000 (the codex prior, unchanged)
    assert.equal(fields.floor_source, 'prior');
  } finally { parkModule._resetForTests(); }
});

test('a throwing read-pool op is null + one console.error, and never a fire of its own', async () => {
  const parkModule = require('../lib/program/park');
  const originalError = console.error;
  const logged = [];
  console.error = (...args) => { logged.push(args); };
  try {
    const lastCall = NOW - 11 * 60000;
    // ctx = MIN_CONTEXT_TOKENS and a ledger drop to the same value: the correct outcome is `low-yield`
    // (floor 120,000, ledger-drop), so the sweep must not fire here — a fire could only come from the
    // error itself being misread as a zero floor.
    const session = quietSession(EM, {
      agentType: 'codex-cli', cmd: 'codex',
      lastPtyActivity: lastCall, lastMeaningfulActivityAt: lastCall,
      _lastTokenSummary: { ctx: 120000, window: 272000, breakdown: { lastUsageAt: ISO(lastCall) } },
    });
    const dropPage = { calls: [ctxRow(120000, lastCall), ctxRow(200000, lastCall - 3600000)] };
    const { S, submits, diagnostics, io } = fakeServer({
      db: programStore(),
      sessions: [session],
      ledger: { runReadPoolOp: async (op) => {
        if (op === 'readLatestCompactionEvent') throw new Error('telemetry.db is busy');
        return dropPage;
      } },
    });
    const deps = wiring.buildStopCompactDeps(S, io);
    assert.equal(await deps.lastCompactionOf(EM), null, 'a throwing read is null, never a throw (HANDLE)');
    assert.equal(logged.length, 1, 'exactly one console.error for the failed read');
    assert.match(String(logged[0][0]), /persisted compaction read failed/);

    assert.deepEqual(await stopCompact.runStopCompactSweep({ trigger: 'sweep', ...deps }),
      { asked: 1, compacted: [], skipped: 1, none: 0 }, 'the error is not evidence of a fireable floor');
    assert.deepEqual(submits, []);
    assert.deepEqual(
      diagnostics.filter((entry) => entry.event === 'stop-compact-skipped').map((entry) => entry.fields),
      [{ reason: 'low-yield', agent: 'codex', ctx: 120000, floor: 120000, floor_source: 'ledger-drop' }],
    );
    // One console.error per failed read (the sweep made a second read) — never a throw into the pass.
    assert.equal(logged.length, 2, 'one console.error per failed read, and the sweep still returned');

    // The control: a pool whose compaction read RESOLVES null produces the byte-identical decision and
    // telemetry — proving the throwing read is handled exactly like "nothing recorded", not as a fire.
    const control = fakeServer({
      db: programStore(),
      sessions: [quietSession(EM, {
        agentType: 'codex-cli', cmd: 'codex',
        lastPtyActivity: lastCall, lastMeaningfulActivityAt: lastCall,
        _lastTokenSummary: { ctx: 120000, window: 272000, breakdown: { lastUsageAt: ISO(lastCall) } },
      })],
      ledger: { runReadPoolOp: async (op) => (op === 'readLatestCompactionEvent' ? null : dropPage) },
    });
    stopCompact._resetForTests();
    const loggedBeforeControl = logged.length;
    const controlDeps = wiring.buildStopCompactDeps(control.S, control.io);
    assert.equal(logged.length, loggedBeforeControl, 'the control read never logs');
    assert.deepEqual(await stopCompact.runStopCompactSweep({ trigger: 'sweep', ...controlDeps }),
      { asked: 1, compacted: [], skipped: 1, none: 0 });
    assert.deepEqual(
      control.diagnostics.filter((entry) => entry.event === 'stop-compact-skipped').map((entry) => entry.fields),
      diagnostics.filter((entry) => entry.event === 'stop-compact-skipped').map((entry) => entry.fields),
    );
  } finally {
    console.error = originalError;
    parkModule._resetForTests();
  }
});

test('meta: 50 alternating restart+sweep cycles never fire while ctx − persisted floor < 40000', async () => {
  const parkModule = require('../lib/program/park');
  parkModule._resetForTests();
  try {
    const compactedAt = NOW - 90 * 60000; // the recorded compaction
    const lastCall = NOW - 11 * 60000;   // an ordinary turn after it
    const session = quietSession(EM, {
      agentType: 'codex-cli', cmd: 'codex',
      lastPtyActivity: lastCall, lastMeaningfulActivityAt: lastCall,
      _lastTokenSummary: { ctx: 150000, window: 272000, breakdown: { lastUsageAt: ISO(lastCall) } },
    });
    const { S, submits, io } = fakeServer({
      db: programStore(),
      sessions: [session],
      ledger: { runReadPoolOp: async (op) => (op === 'readLatestCompactionEvent'
        ? { at: compactedAt, postTokens: 140000 }
        : { calls: [ctxRow(150000, lastCall)] }) },
    });
    const deps = wiring.buildStopCompactDeps(S, io);
    let fires = 0;
    for (let cycle = 0; cycle < 50; cycle += 1) {
      // ── restart ── the in-process map is emptied exactly as lib/program/park.js:107 does.
      parkModule._resetForTests();
      // Alternate the badge between the compaction's own (boundary-bearing) reading and the ordinary
      // turn after it: both shapes must land on the SAME persisted floor.
      session._lastTokenSummary = cycle % 2 === 0
        ? { ctx: 150000, window: 272000, breakdown: { lastUsageAt: ISO(lastCall) } }
        : {
          ctx: 150000, window: 272000, breakdown: { lastUsageAt: ISO(lastCall) },
          compactBoundary: { trigger: 'provider', preTokens: 0, postTokens: 140000, at: compactedAt, source: 'codex-token-count' },
        };
      const summary = await stopCompact.runStopCompactSweep({ trigger: 'sweep', ...deps });
      fires += summary.compacted.length;
    }
    assert.equal(fires, 0, '150,000 − 140,000 = 10,000 < MIN_GAIN_TOKENS: never a fire across 50 restarts');
    assert.deepEqual(submits, []);
  } finally { parkModule._resetForTests(); }
});

test('probe: a session that GREW past the durable floor still fires (the fallback never blanket-blocks)', async () => {
  const parkModule = require('../lib/program/park');
  parkModule._resetForTests();
  try {
    const compactedAt = NOW - 45 * 60000;       // the recorded compaction …
    const laterCall = compactedAt + 20 * 60000; // … and a REAL model call 20 min after it (25 min idle)
    const session = quietSession(EM, {
      agentType: 'codex-cli', cmd: 'codex',
      lastPtyActivity: laterCall, lastMeaningfulActivityAt: laterCall,
      _lastTokenSummary: { ctx: 135000, window: 272000, breakdown: { lastUsageAt: ISO(laterCall) } },
    });
    const { S, submits, diagnostics, io } = fakeServer({
      db: programStore(),
      sessions: [session],
      ledger: { runReadPoolOp: poolWith({ ctx: 135000, lastCallAtMs: laterCall, compaction: { at: compactedAt, postTokens: 40000 } }) },
    });
    const deps = wiring.buildStopCompactDeps(S, io);
    assert.equal(await stopCompact.runStopCompact(EM, deps), 'compacted');
    assert.equal(submits.length, 1);
    assert.equal(submits[0].text, '/compact');
    const fields = diagnostics.find((entry) => entry.event === 'stop-compact').fields;
    assert.equal(fields.floor, 40000);
    assert.equal(fields.gain, 95000); // 135,000 − 40,000 ≥ MIN_GAIN_TOKENS
    assert.equal(fields.floor_source, 'observed-compaction');
  } finally { parkModule._resetForTests(); }
});

test('lastCompactionOf is null, never a throw, with no read pool wired at all', async () => {
  const parkModule = require('../lib/program/park');
  parkModule._resetForTests();
  try {
    const { S } = fakeServer({ db: programStore(), sessions: [quietSession(EM)] });
    const deps = wiring.buildStopCompactDeps(S, {}); // no io.runReadPoolOp
    assert.equal(await deps.lastCompactionOf(EM), null);
  } finally { parkModule._resetForTests(); }
});

// ── the read-pool op body itself (lib/read-pool-extension-ops.js#readLatestCompactionEvent) ─────
//
// The op reads the TELEMETRY handle, not the base one: `ctm_runtime_events` is a telemetry-domain
// table (lib/db-domain-tables.js) and physically lives in `<dataDir>/telemetry.db` after the domain
// flip, so a one-DB fixture would pass while production fails. The fixture makes that explicit — the
// BASE handle deliberately has NO `ctm_runtime_events` table (an op on it would throw), and only the
// telemetry handle does. A fresh temp dir, no in-tree write, every handle closed.

test('readLatestCompactionEvent reads the TELEMETRY handle and returns the newest eligible row', async () => {
  const os = require('node:os');
  const fs = require('node:fs');
  const path = require('node:path');
  const { runExtensionOp } = require('../lib/read-pool-extension-ops');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-stop-compact-'));
  const telemetry = new Database(path.join(dir, 'telemetry.db'));
  const base = new Database(':memory:'); // deliberately table-less: proves the resolver is used
  OPEN_DBS.push(base);
  try {
    telemetry.exec(`CREATE TABLE ctm_runtime_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE,
      idempotency_key TEXT NOT NULL UNIQUE,
      ctm_session_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      post_tokens INTEGER,
      created_at_ms INTEGER NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    )`);
    const insert = telemetry.prepare(`INSERT INTO ctm_runtime_events
      (event_id, idempotency_key, ctm_session_id, event_type, post_tokens, created_at_ms) VALUES (?,?,?,?,?,?)`);
    insert.run('e1', 'k1', EM, 'context_compacted', 140000, NOW - 3600000);
    insert.run('e2', 'k2', EM, 'context_compacted', 200000, NOW - 1800000); // newest ELIGIBLE row wins
    insert.run('e3', 'k3', EM, 'context_token_usage', 999, NOW - 600000);    // wrong type → ineligible
    insert.run('e4', 'k4', EM, 'context_compacted', 0, NOW - 30000);         // post_tokens 0 → ineligible
    insert.run('e5', 'k5', TL, 'context_compacted', 40000, NOW - 60000);     // another session

    const ctx = { readonlyRoutedDb: () => base, readonlyTelemetryDb: () => telemetry, transferJson: (value) => value };
    assert.deepEqual(
      runExtensionOp('readLatestCompactionEvent', { dbPath: ':memory:', ctmSessionId: EM }, ctx),
      { at: NOW - 1800000, postTokens: 200000 },
      'the newest row with a positive post_tokens, not the newest row and not the base handle',
    );
    assert.equal(runExtensionOp('readLatestCompactionEvent', { dbPath: ':memory:', ctmSessionId: OWNER }, ctx), null, 'no eligible row → null');
    assert.equal(runExtensionOp('readLatestCompactionEvent', { dbPath: ':memory:' }, ctx), null, 'no session id → null, never a read');

    // The failure path: with no telemetry resolver the op falls to the base handle, which has no table —
    // it THROWS, and the caller (lib/program/park-wiring.js#persistedCompactionOf) turns that into
    // console.error + null. The op never swallows the failure itself.
    assert.throws(
      () => runExtensionOp('readLatestCompactionEvent', { dbPath: ':memory:', ctmSessionId: EM },
        { readonlyRoutedDb: () => base, transferJson: (value) => value }),
      /ctm_runtime_events/,
    );
  } finally {
    telemetry.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
