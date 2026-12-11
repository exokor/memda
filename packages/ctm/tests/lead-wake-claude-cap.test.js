'use strict';

// A Claude lead whose worker is already armed is never parked in a wait Claude Code
// will background.
//
// Measured (Box A, Nov 1-15): `memda_worker_wait` was backgrounded 2,236 times -- Claude Code
// moves an MCP tool call to the background after 120 s and its completion costs one more wake — the
// current design DROPPED the Claude wait clamp, so the only fix under test here is (1) the armed-marker
// EVIDENCE that decides hook mode without trusting the settings-file probe (which answered 'wait'
// 2,725 times while the watcher fired) plus (2) the wait handlers' early return for a worker whose
// watcher is already armed. `capWaitMsForLead` is checked to keep main's rule: Claude uncapped.
//
// Every dependency is FAKE or injected: the state dir is a per-file tmp dir (the dir the handlers
// resolve their `.armed` markers under), the fs reader is a fresh facade per case (the module caches
// its evidence answer per LEAD, keyed by that reader), and `waitForWorkers` is a stub whose promise
// never settles on the hook-armed path (so any answer at all proves no parking happened). No
// api-router is reached, so this file stays in the UNIT tier (tools/tier-placement-lint.js): the
// handlers are called directly, exactly as the router's own registration calls them.

const test = require('node:test');
const { describe } = test;
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The switchboard the part reads (`S.workerObservability`, `S.isTerminalWorkerRow`, `S.NEXT_STEPS`,
// `S.resolveRuntimeGoalToken`, ...) is populated by lib/api/sessions.js's own loader; requiring it
// binds nothing at import and starts no server.
const S = require('../lib/api/sessions/state');
require('../lib/api/sessions');
const functions1 = require('../lib/api/sessions/parts/01-functions');
const leadWake = require('../lib/session-create/lead-wake');
const workerWatch = require('../lib/session-create/worker-watch');
const obs = require('../lib/session-create/worker-observability');

const {
  leadWakeMode, capWaitMsForLead, hookArmedForWorker,
  CODEX_LEAD_WAIT_CAP_MS, ARMED_EVIDENCE_TTL_MS, HOOK_CACHE_TTL_MS,
} = leadWake;

const LEAD_ID = 'lead-ctm-1';
const WORKER_ID = 'w-1';
const PORT = 3456;
const CLAUDE_MAX_MS = 540000; // lib/api/sessions/parts/01-functions.js WORKER_WAIT_MAX_MS, restated
const HOOK_ARMED_NEXT_STEP = 'End your turn now; the worker-watch hook wakes you once when this worker finishes, fails or asks a question.';

// A fresh data dir per file: the dir the handlers resolve their armed markers under. Created with
// mkdtemp(os.tmpdir()) so the tier classifier reads it as a unit-safe fixture (no in-tree write).
const STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-wake-cap-'));

test.after(() => {
  try { fs.rmSync(STATE_DIR, { recursive: true, force: true }); } catch { /* best effort: the run root reaps the tmp dir */ }
});

// The fs facade the module reads markers through. A NEW object per case: the armed-marker answer is
// cached per (reader, lead) for HOOK_CACHE_TTL_MS, and one shared reader would leak a case's answer
// into the next one.
function freshFs() {
  return {
    readdirSync: (dir) => fs.readdirSync(dir),
    statSync: (file) => fs.statSync(file),
    existsSync: (file) => fs.existsSync(file),
  };
}

// ─── the hook probe (the reader, restated so every evidence case is deterministic) ─────────

const statusInstalled = () => ({ state: 'ok', missing: [], extra: [], filePath: '/home/u/.claude/settings.json' });
const statusMissing = () => ({
  state: 'drifted',
  missing: [{ kind: 'Stop', matcher: '', command: 'ctm-hook', timeout: 15, route: 'worker-watch' }],
  extra: [],
  filePath: '/home/u/.claude/settings.json',
});

// A Claude lead, exactly the two reads lib/session-create/lead-wake.js performs (the live session
// map, then the agent_sessions row). The probe is injected, never read from the real home dir.
function claudeDeps(extra = {}) {
  return {
    getSession: (id) => (String(id) === LEAD_ID ? { type: 'claude-code' } : null),
    hookStatus: statusInstalled,
    port: PORT,
    fs: freshFs(),
    stateDir: STATE_DIR,
    ...extra,
  };
}

// The marker the WATCHER writes for one worker -- the exact path `armedPathFor` names.
function writeArmedMarker({ lead = LEAD_ID, worker = WORKER_ID, ageMs = 0 } = {}) {
  const file = workerWatch.armedPathFor(STATE_DIR, lead, worker);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ generation: 1, armed_at_ms: Date.now(), pid: process.pid }));
  if (ageMs > 0) {
    const when = new Date(Date.now() - ageMs);
    fs.utimesSync(file, when, when);
  }
  return file;
}

// Any other lead-dir marker (a `.delivered`, or a worker this case does not care about).
function writeLeadDirMarker({ lead = LEAD_ID, name = `other${Date.now()}.delivered`, ageMs = 0 } = {}) {
  const dir = workerWatch.leadDirFor(STATE_DIR, lead);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify({ generation: 1 }));
  if (ageMs > 0) {
    const when = new Date(Date.now() - ageMs);
    fs.utimesSync(file, when, when);
  }
  return file;
}

function clearMarkers({ lead = LEAD_ID } = {}) {
  try { fs.rmSync(workerWatch.leadDirFor(STATE_DIR, lead), { recursive: true, force: true }); } catch { /* nothing to clear */ }
}

describe('leadWakeMode reads the armed-marker evidence the watcher writes', () => {
  test('a fresh `.armed` marker for the lead reads hook even when the probe says NOT installed', () => {
    clearMarkers();
    writeArmedMarker();
    assert.equal(leadWakeMode(LEAD_ID, claudeDeps({ hookStatus: statusMissing, now: () => 1_000 })), 'hook');
  });

  test('a fresh `.delivered` marker is the same evidence (the watcher finished a run for this lead)', () => {
    clearMarkers();
    writeLeadDirMarker({ name: 'w-old.delivered' });
    assert.equal(leadWakeMode(LEAD_ID, claudeDeps({ hookStatus: statusMissing, now: () => 1_000 })), 'hook');
  });

  test('a marker older than 24 h is history, not evidence: the probe answers', () => {
    clearMarkers();
    writeArmedMarker({ ageMs: ARMED_EVIDENCE_TTL_MS + 60_000 });
    assert.equal(leadWakeMode(LEAD_ID, claudeDeps({ hookStatus: statusMissing })), 'wait');
    assert.equal(leadWakeMode(LEAD_ID, claudeDeps({ hookStatus: statusInstalled })), 'hook', 'the probe still decides');
  });

  test('an empty lead dir falls back to the probe (no marker, no evidence)', () => {
    clearMarkers();
    fs.mkdirSync(workerWatch.leadDirFor(STATE_DIR, LEAD_ID), { recursive: true });
    assert.equal(leadWakeMode(LEAD_ID, claudeDeps({ hookStatus: statusMissing, now: () => 1_000 })), 'wait');
    assert.equal(leadWakeMode(LEAD_ID, claudeDeps({ hookStatus: statusInstalled, now: () => 1_000 })), 'hook');
  });

  test('a missing lead dir falls back to the probe too -- no throw', () => {
    clearMarkers();
    assert.equal(leadWakeMode(LEAD_ID, claudeDeps({ hookStatus: statusMissing, now: () => 1_000 })), 'wait');
    assert.equal(leadWakeMode(LEAD_ID, claudeDeps({ hookStatus: statusInstalled, now: () => 1_000 })), 'hook');
  });

  test('the harness still comes first: a Codex lead with an armed marker reads wait', () => {
    clearMarkers();
    writeArmedMarker();
    const deps = claudeDeps({ getSession: () => ({ type: 'codex' }) });
    assert.equal(leadWakeMode(LEAD_ID, deps), 'wait');
  });

  test('an unknown harness with an armed marker reads wait (never a promise it cannot keep)', () => {
    clearMarkers();
    writeArmedMarker();
    const deps = claudeDeps({ getSession: () => null, dbModule: {} });
    assert.equal(leadWakeMode(LEAD_ID, deps), 'wait');
  });

  test('the evidence is cached per lead for HOOK_CACHE_TTL_MS (one readdir per window)', () => {
    clearMarkers();
    writeArmedMarker();
    let reads = 0;
    let clock = 5_000;
    const countingFs = { ...freshFs(), readdirSync: (dir) => { reads += 1; return fs.readdirSync(dir); } };
    const deps = claudeDeps({ fs: countingFs, hookStatus: statusMissing, now: () => clock });
    assert.equal(leadWakeMode(LEAD_ID, deps), 'hook');
    assert.equal(leadWakeMode(LEAD_ID, deps), 'hook');
    assert.equal(reads, 1, 'the second call inside the window is served from the cache');
    clock += HOOK_CACHE_TTL_MS - 1;
    assert.equal(leadWakeMode(LEAD_ID, deps), 'hook');
    assert.equal(reads, 1, 'still inside the window');
    clock += 2;
    assert.equal(leadWakeMode(LEAD_ID, deps), 'hook');
    assert.equal(reads, 2, 'the window expired -> one fresh read');
  });

  test('hookArmedForWorker is the per-worker read, LIVE (never cached), and false for a stranger', () => {
    clearMarkers();
    writeArmedMarker({ worker: WORKER_ID });
    const deps = { fs: freshFs(), stateDir: STATE_DIR };
    assert.equal(hookArmedForWorker(LEAD_ID, WORKER_ID, deps), true);
    assert.equal(hookArmedForWorker(LEAD_ID, 'other-worker', deps), false);
    assert.equal(hookArmedForWorker('other-lead', WORKER_ID, deps), false);
    assert.equal(hookArmedForWorker('', WORKER_ID, deps), false);
    assert.equal(hookArmedForWorker(LEAD_ID, '', deps), false);
    // live, not cached: a marker appearing AFTER a false read is seen by the very next call
    assert.equal(hookArmedForWorker(LEAD_ID, 'later-worker', deps), false);
    writeArmedMarker({ worker: 'later-worker' });
    assert.equal(hookArmedForWorker(LEAD_ID, 'later-worker', deps), true);
  });

  test('an unreadable marker dir is never a throw (a lead with no watcher state)', () => {
    const boom = () => { throw new Error('EACCES'); };
    const deps = claudeDeps({ fs: { readdirSync: boom, statSync: boom, existsSync: boom }, hookStatus: statusMissing, now: () => 1_000 });
    assert.equal(leadWakeMode(LEAD_ID, deps), 'wait');
    assert.equal(hookArmedForWorker(LEAD_ID, WORKER_ID, deps), false);
  });

  test('the 24 h window is the intended value (the current revision keeps the evidence, drops the cap)', () => {
    assert.equal(ARMED_EVIDENCE_TTL_MS, 24 * 60 * 60 * 1000);
    assert.equal(capWaitMsForLead(900_000, LEAD_ID, claudeDeps()), 900_000, 'a Claude lead keeps its budget');
  });
});

describe('capWaitMsForLead: Codex 280 s, Claude and unknown untouched', () => {
  test('a Claude lead asking for 240000 keeps 240000 (the clamp is dropped)', () => {
    assert.equal(capWaitMsForLead(240000, LEAD_ID, claudeDeps()), 240000);
  });

  test('the cap is a ceiling, never a floor', () => {
    assert.equal(capWaitMsForLead(60_000, LEAD_ID, claudeDeps()), 60_000);
    assert.equal(capWaitMsForLead(1000, LEAD_ID, claudeDeps()), 1000);
  });

  test('both Claude spellings are uncapped (live type and the agent_sessions row)', () => {
    assert.equal(capWaitMsForLead(240000, LEAD_ID, claudeDeps()), 240000, 'type claude-code');
    assert.equal(capWaitMsForLead(240000, LEAD_ID, claudeDeps({ getSession: () => ({ type: 'claude' }) })), 240000, 'type claude');
    assert.equal(capWaitMsForLead(240000, LEAD_ID, claudeDeps({
      getSession: () => null, dbModule: { getAgentSessionByCtmId: () => ({ provider: 'claude-code' }) },
    })), 240000, 'row provider claude-code');
  });

  test('Codex is unchanged: 240000 stays 240000, 300000 is held at 280000', () => {
    const codexDeps = claudeDeps({ getSession: () => ({ type: 'codex' }) });
    assert.equal(capWaitMsForLead(240000, LEAD_ID, codexDeps), 240000);
    assert.equal(capWaitMsForLead(300000, LEAD_ID, codexDeps), CODEX_LEAD_WAIT_CAP_MS);
    assert.equal(capWaitMsForLead(900_000, LEAD_ID, codexDeps), CODEX_LEAD_WAIT_CAP_MS);
  });

  test('an unknown harness is never silently capped -- not even with an armed marker present', () => {
    clearMarkers();
    writeArmedMarker();
    assert.equal(capWaitMsForLead(900_000, LEAD_ID, claudeDeps({ getSession: () => null, dbModule: {} })), 900_000);
    assert.equal(capWaitMsForLead(900_000, '', claudeDeps()), 900_000);
  });
});

// ─── The wait handlers' hook-armed early return ──────────────────────────────────────────

const RUNTIME_TOKEN = 'lead-wake-claude-cap-' + 'c'.repeat(24);
const realWaitForWorkers = obs.waitForWorkers;
const captured = [];

// A handle whose promise NEVER settles: a route that parks would hang, so any answer at all proves
// the early return (the hook-armed path releases the handle without awaiting it).
function neverResolvingHandle(options) {
  captured.push(options);
  return { promise: new Promise(() => {}), release() {}, setGeneration() {} };
}

// A handle that answers 'timeout' immediately: the parked path, proved without waiting the budget out.
function timingOutHandle(options) {
  captured.push(options);
  return {
    promise: Promise.resolve({ why: 'timeout', workerId: null, detail: null, decisions: [] }),
    release() {},
    setGeneration() {},
  };
}

function fakeReqRes(pathname) {
  const req = { method: 'GET', headers: { authorization: `Bearer ${RUNTIME_TOKEN}` } };
  const res = {
    statusCode: null, body: null, writableEnded: false, on() {},
    writeHead(code) { this.statusCode = code; },
    end(text) { this.body = text ? JSON.parse(text) : null; },
  };
  return { req, res, url: new URL(`http://127.0.0.1${pathname}`) };
}

function workerRow(over = {}) {
  return { ctm_session_id: WORKER_ID, parent_ctm_session_id: LEAD_ID, route_alias: 'route-a', model: 'model-b', ...over };
}

function configureRoutes({ liveLeadType = 'claude', rows = [workerRow()], status = { status: 'working', generation: 1 } } = {}) {
  functions1.configure({
    sendJsonResponse: (res, statusCode, payload) => { res.statusCode = statusCode; res.body = payload; },
    readJsonRequestBody: async () => ({}),
    getSession: (id) => (id === LEAD_ID && liveLeadType ? { id, type: liveLeadType } : null),
    fs: freshFs(),
    stateDir: STATE_DIR,
    delegateWorker: {
      getWorkerStatus: () => status,
      resolveParentCtmSessionId: () => ({ parent_ctm_session_id: LEAD_ID, parent_resolution: 'live' }),
      markAcknowledged: () => {},
      markConsumed: () => {},
      markAgentConsumed: () => {},
    },
    oauthProxySupervisor: { extendWorkerToken: async () => {} },
    dbModule: {
      getWorkerSession: () => workerRow(),
      getAgentSessionByCtmId: () => null,
      listWorkerSessionsByParent: () => rows,
    },
  });
  // The hook probe is not a configure() key: it is read through the same dep bag the module shares,
  // so a deterministic probe is installed on that bag (production falls back to the real installer).
  S._deps.hookStatus = statusMissing;
  S._deps.port = PORT;
}

const SINGLE_PATH = `/api/sessions/${WORKER_ID}/worker-status?wait_ms=${CLAUDE_MAX_MS}&lead_agent_session_id=lead-thread`;
const WHOLE_SET_PATH = `/api/sessions/workers/wait?lead_agent_session_id=lead-thread&wait_ms=${CLAUDE_MAX_MS}`;

test.before(() => {
  process.env.CTM_TOKEN = RUNTIME_TOKEN;
  obs.waitForWorkers = neverResolvingHandle;
});

test.after(() => {
  obs.waitForWorkers = realWaitForWorkers;
  delete process.env.CTM_TOKEN;
});

async function runSingle() {
  const { req, res, url } = fakeReqRes(SINGLE_PATH);
  await functions1.handleWorkerStatus(req, res, WORKER_ID, url);
  return res;
}

async function runWholeSet() {
  const { req, res, url } = fakeReqRes(WHOLE_SET_PATH);
  await functions1.handleWorkersWait(req, res, url);
  return res;
}

// Run one case on the parked path (a handle that answers 'timeout' at once), then restore the
// never-settling stub.
async function withTimingOutHandle(fn) {
  obs.waitForWorkers = timingOutHandle;
  try {
    captured.length = 0;
    return await fn();
  } finally {
    obs.waitForWorkers = neverResolvingHandle;
  }
}

describe('a hook-armed Claude lead is never parked', () => {
  test('single-worker wait: armed + live worker answers at once with woke_on hook_armed', async () => {
    clearMarkers();
    writeArmedMarker();
    configureRoutes();
    captured.length = 0;
    const res = await runSingle();
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.woke_on, 'hook_armed');
    assert.equal(res.body.lead_next_step, HOOK_ARMED_NEXT_STEP);
    assert.equal(captured.length, 1, 'the waiter is created and released, never awaited');
    assert.equal(captured[0].waitMs, CLAUDE_MAX_MS, 'a Claude lead keeps its full budget (the clamp is dropped)');
  });

  test('whole-set wait: every live worker armed answers at once with woke_on hook_armed', async () => {
    clearMarkers();
    writeArmedMarker({ worker: WORKER_ID });
    configureRoutes();
    captured.length = 0;
    const res = await runWholeSet();
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.woke_on, 'hook_armed');
    assert.equal(res.body.lead_next_step, HOOK_ARMED_NEXT_STEP);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].waitMs, CLAUDE_MAX_MS, 'a Claude lead keeps its full budget');
  });

  test('single-worker wait: a TERMINAL worker returns its status as before (armed or not)', async () => {
    clearMarkers();
    writeArmedMarker();
    configureRoutes({ status: { status: 'report_ready', generation: 1 } });
    captured.length = 0;
    const res = await runSingle();
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.woke_on, 'terminal');
    assert.equal(res.body.status, 'report_ready');
    assert.notEqual(res.body.lead_next_step, HOOK_ARMED_NEXT_STEP, 'a terminal fact is the wake, not the watcher');
  });

  test('single-worker wait: an UNARMED worker on a Claude lead parks with the full budget (no clamp)', async () => {
    clearMarkers();
    configureRoutes();
    const res = await withTimingOutHandle(() => runSingle());
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.woke_on, 'timeout', 'it really parked, then timed out');
    assert.equal(captured.length, 1);
    assert.equal(captured[0].waitMs, CLAUDE_MAX_MS);
  });

  test('whole-set wait: ONE unarmed live worker keeps the wait parked (its fact would be lost)', async () => {
    clearMarkers();
    writeArmedMarker({ worker: WORKER_ID });
    configureRoutes({ rows: [workerRow(), workerRow({ ctm_session_id: 'w-2' })] });
    const res = await withTimingOutHandle(() => runWholeSet());
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.woke_on, 'timeout');
    assert.equal(captured.length, 1);
  });

  test('whole-set wait: an all-terminal set is answered as today, never as hook-armed', async () => {
    clearMarkers();
    writeArmedMarker({ worker: WORKER_ID });
    // A terminal row that is NOT pending (its report was delivered: the lane-silent-stall reader reads
    // runtime_json.report_delivered_generation, not consumed_at) -- neither terminal mail nor a live set.
    configureRoutes({ rows: [workerRow({ terminal_status: 'report_ready', terminal_at: '2026-01-01T00:00:00Z', consumed_at: '2026-01-01T00:00:01Z', runtime_json: JSON.stringify({ report_delivered_generation: 1 }) })] });
    const res = await withTimingOutHandle(() => runWholeSet());
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.woke_on, 'timeout');
  });

  test('a Codex lead with an armed marker is never given the hook-armed answer', async () => {
    clearMarkers();
    writeArmedMarker({ worker: WORKER_ID });
    configureRoutes({ liveLeadType: 'codex' });
    const res = await withTimingOutHandle(() => runWholeSet());
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.woke_on, 'timeout');
    assert.equal(captured[0].waitMs, CODEX_LEAD_WAIT_CAP_MS);
  });
});
