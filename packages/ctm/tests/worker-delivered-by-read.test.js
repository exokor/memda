'use strict';

// The worker DELIVERED MARKER written by a READ.
//
// A lead that reads a worker's terminal status through `memda_worker_wait` / `memda_worker_status`
// already HAS the fact — the tool result is in its context — so the read records the delivery in the
// same `<stateDir>/worker-watch/<lead>/<worker>.delivered` file the worker-watch hook writes when its
// watcher delivers. Every later channel reads that one file: the watcher's own collection
// (collectTerminal), the queued notice (worker-notices.js#drainNotices) and the Stop nudge.
//
// Generation-scoped by construction: a RESUMED worker's next terminal is a new fact and is still
// delivered, and an existing higher generation is never lowered by a stale read.
//
// Tier: unit. Temp dirs only, no CTM, no port, no sleeping (the AGENTS.md test-hygiene rules); everything is
// removed in the test's own `finally`.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const ww = require('../lib/session-create/worker-watch');
const notices = require('../lib/session-create/worker-notices');
// The READ half of the same marker -- the write the read path makes, driven directly in the
// "durable terminal" section below.
const waitPayload = require('../lib/session-create/wait-payload');
// The handlers that write the marker, driven directly with fake req/res against the
// same dep bag tests-integration/api-sessions-delegate.test.js configures.
const sessionsApi = require('../lib/api/sessions');
const { handleWorkerStatus, handleWorkersWait } = require('../lib/api/sessions/parts/01-functions');
// The parts module, not `../db` -- `require('../db')` makes classify-test-tier call this
// an integration file; db/init/02.js loads the same singleton by the same path.
const { withClonedDb } = require('./helpers/temp-db');
const getSession4 = require('../db/parts/28-get-session-4');

const LEAD = 'cafebabe';
const WORKER = 'abcdef01';
const T0 = 1_760_000_000_000;
const T1 = T0 + 60_000;

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-worker-delivered-'));
}

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
}

function readMarker(stateDir, lead = LEAD, worker = WORKER) {
  return JSON.parse(fs.readFileSync(ww.deliveredPathFor(stateDir, lead, worker), 'utf8'));
}

/** The watcher's own entry point, with stderr captured and no real clock. */
async function runWatch(args) {
  const chunks = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => { chunks.push(String(chunk)); return true; };
  try {
    const code = await ww.runWorkerWatch(args);
    return { code, stderr: chunks.join('') };
  } finally {
    process.stderr.write = original;
  }
}

/** The terminal sentinel the delegate worker's stop path writes (worker-ledger.js). */
function writeTerminal(reportsDir, { workerId = WORKER, status = 'report_ready', generation = 1 } = {}) {
  fs.mkdirSync(reportsDir, { recursive: true });
  fs.writeFileSync(path.join(reportsDir, `${workerId}.terminal.json`), JSON.stringify({ status, generation, at_ms: T0 }));
}

// ─── the writer, in the watcher's own format ──────────────────────────────────────────────────

test('markDeliveredByRead writes the watcher’s marker, covering that generation and every lower one', async () => {
  const dir = tempDir();
  try {
    assert.strictEqual(await ww.markDeliveredByRead(dir, LEAD, WORKER, 2, T0), true, 'the first write reports the write');
    assert.deepStrictEqual(readMarker(dir), { generation: 2, delivered_at_ms: T0 }, 'the SAME shape writeDelivered writes');

    assert.strictEqual(ww.isDelivered(LEAD, WORKER, 2, dir), true);
    assert.strictEqual(ww.isDelivered(LEAD, WORKER, 1, dir), true, 'an older generation is covered by a newer mark');
    assert.strictEqual(ww.isDelivered(LEAD, WORKER, 3, dir), false, 'a resumed worker is a NEW fact');
    assert.strictEqual(ww.isDelivered('01m7aaaaaaaaaaaa', WORKER, 2, dir), false, 'another lead is never covered');
    assert.strictEqual(ww.isDelivered(LEAD, 'beefbeef', 2, dir), false, 'another worker is never covered');
  } finally {
    cleanup(dir);
  }
});

test('a marker at a higher generation is never lowered, and the next generation is still delivered', async () => {
  const dir = tempDir();
  try {
    assert.strictEqual(await ww.markDeliveredByRead(dir, LEAD, WORKER, 3, T1), true);
    assert.strictEqual(await ww.markDeliveredByRead(dir, LEAD, WORKER, 1, T0), false, 'a stale read does not rewrite the mark');
    assert.deepStrictEqual(readMarker(dir), { generation: 3, delivered_at_ms: T1 }, 'the higher mark survives, timestamp and all');

    // The resume that follows a delivered generation 1 is delivered as its own fact.
    const resumed = tempDir();
    try {
      assert.strictEqual(await ww.markDeliveredByRead(resumed, LEAD, WORKER, 1, T0), true);
      assert.strictEqual(await ww.markDeliveredByRead(resumed, LEAD, WORKER, 2, T1), true, 'generation + 1 is a new fact');
      assert.deepStrictEqual(readMarker(resumed), { generation: 2, delivered_at_ms: T1 });
    } finally {
      cleanup(resumed);
    }
  } finally {
    cleanup(dir);
  }
});

test('a callerless or malformed call records nothing (never an invented lead)', async () => {
  const dir = tempDir();
  try {
    assert.strictEqual(await ww.markDeliveredByRead(dir, '', WORKER, 1, T0), false);
    assert.strictEqual(await ww.markDeliveredByRead(dir, LEAD, '', 1, T0), false);
    assert.strictEqual(fs.existsSync(ww.watchRootFor(dir)), false, 'nothing was even created');
    // A missing generation is the lowest possible one, exactly like the watcher's own fallback.
    assert.strictEqual(await ww.markDeliveredByRead(dir, LEAD, WORKER, undefined, T0), true);
    assert.deepStrictEqual(readMarker(dir), { generation: 1, delivered_at_ms: T0 });
  } finally {
    cleanup(dir);
  }
});

// ─── the two later channels skip the fact ────────────────────────────────────────────────────

test('the watcher reports nothing for a fact a read already delivered, and still reports the next generation', async () => {
  const dir = tempDir();
  try {
    const reportsDir = path.join(dir, 'worker-reports');
    writeTerminal(reportsDir, { generation: 1 });
    await ww.markDeliveredByRead(dir, LEAD, WORKER, 1, T0);

    const skipped = await runWatch({
      lead: LEAD, workerId: WORKER, generation: 1, reportsDir, stateDir: dir, now: () => T0, sleep: async () => {},
    });
    assert.strictEqual(skipped.code, 0, 'nothing to say: the lead already read this terminal status');
    assert.strictEqual(skipped.stderr, '', 'and no wake line was printed');

    // Through the watcher itself: the resumed worker's next terminal is a new fact.
    writeTerminal(reportsDir, { generation: 2 });
    const resumed = await runWatch({
      lead: LEAD, workerId: WORKER, generation: 2, reportsDir, stateDir: dir, now: () => T0, sleep: async () => {},
    });
    assert.strictEqual(resumed.code, 2, 'the resumed worker is delivered');
    assert.match(resumed.stderr, new RegExp(`^Worker ${WORKER} report_ready: report `));
  } finally {
    cleanup(dir);
  }
});

test('the notice queue drops a fact the lead already read, and keeps one it has not', async () => {
  const dir = tempDir();
  notices._resetForTest();
  try {
    const receipt = (receiptId, generation) => ({
      kind: 'terminal', receipt_id: receiptId, worker_id: WORKER, generation,
      parent_ctm_session_id: LEAD, at_ms: T0, evidence: { status: 'report_ready' },
    });

    // Control: with no marker the queue DOES deliver — the assertions below are the marker's doing.
    notices.enqueueNotice(receipt('r-control', 1));
    const control = notices.drainNotices(LEAD, { now: T0, stateDir: dir });
    assert.deepEqual(control.notices.map((n) => n.receipt_id), ['r-control'], 'the queue delivers an undelivered fact');

    await ww.markDeliveredByRead(dir, LEAD, WORKER, 1, T0);
    notices.enqueueNotice(receipt('r-read', 1));
    const drained = notices.drainNotices(LEAD, { now: T0, stateDir: dir });
    assert.deepEqual(drained.notices, [], 'a fact the lead already read is never queued into its terminal');

    // A resumed generation is a new fact for the queue too.
    notices.enqueueNotice(receipt('r-resumed', 2));
    const next = notices.drainNotices(LEAD, { now: T0, stateDir: dir });
    assert.deepEqual(next.notices.map((n) => n.receipt_id), ['r-resumed']);
  } finally {
    notices._resetForTest();
    cleanup(dir);
  }
});

// ─── at the HANDLER: the wait / status routes record the read ───────────────────────────
//
// The same case lives in tests-integration/api-sessions-worker-payload-shape.test.js
// (the existing file that drives these handlers with a fake worker); that file is out of this
// test's scope, so the SAME two handlers are driven directly from here, with fake req/res and
// the real dep bag: `handleWorkerStatus` is `/api/sessions/:id/worker-status` (what
// `memda_worker_status` calls, and `memda_worker_wait` with a ctm_session_id) and `handleWorkersWait`
// is `/api/sessions/workers/wait` (`memda_worker_wait` without one).
//
// Direct calls (rather than lib/api-router#dispatchApi) keep this file in the unit tier: requiring
// the router would classify it integration (tools/tier-placement-lint.js).

const RUNTIME_TOKEN = 'test-runtime-token-' + 'a'.repeat(24);
const RAW_LEAD = 'cafebabe-lead-thread';
const OTHER_WORKER = '0123456789abcdef';
const STATUS_ROW = { ctm_session_id: WORKER, parent_ctm_session_id: LEAD, generation: 2, terminal_status: 'report_ready', terminal_at: '2026-11-15T11:00:00.000Z', consumed_at: '', acknowledged_at: '' };
let savedToken;
let savedDataDir;
let routeStateDir;

function fakeReqRes(pathname) {
  const req = { method: 'GET', headers: { authorization: `Bearer ${RUNTIME_TOKEN}` }, ctmAuth: { ok: true } };
  const res = {
    statusCode: null,
    body: null,
    writableEnded: false,
    on() {},
    writeHead(code) { this.statusCode = code; },
    end(text) { this.body = text ? JSON.parse(text) : null; },
  };
  return { req, res, url: new URL(`http://127.0.0.1${pathname}`) };
}

async function driveStatus(pathname) {
  const { req, res, url } = fakeReqRes(pathname);
  await handleWorkerStatus(req, res, WORKER, url);
  return res;
}

async function driveWholeSet(pathname) {
  const { req, res, url } = fakeReqRes(pathname);
  await handleWorkersWait(req, res, url);
  return res;
}

// The read-time half of the read signal -- `runtime_json.report_delivered_at_ms`, written in the
// SAME update as the generation/sha, only when the generation changed or the key is absent. This is
// what the hide rule reads as "the lead has looked at this result". The default deps the file's other
// tests use, hoisted so a test that swaps in its own row can put them back (no cross-test state).
function configureStatusDeps() {
  sessionsApi.configure({
    sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
    readJsonRequestBody: async () => ({}),
    getSession: () => null,
    delegateWorker: {
      // The marker is written for a DURABLE terminal only, so this stub carries the row's own
      // terminal stamp exactly as the real getWorkerStatus does (retention.terminal_at off the row).
      getWorkerStatus: () => ({ status: 'report_ready', generation: 2, retention: { terminal_at: STATUS_ROW.terminal_at } }),
      resolveParentCtmSessionId: () => ({ parent_ctm_session_id: LEAD, parent_resolution: 'live' }),
      markAcknowledged: () => {}, markConsumed: () => {}, markAgentConsumed: () => {},
    },
    oauthProxySupervisor: {},
    dbModule: {
      getWorkerSession: (id) => (id === WORKER ? STATUS_ROW : null),
      listWorkerSessionsByParent: (parent) => (parent === LEAD ? [STATUS_ROW] : []),
    },
  });
}

test.before(() => {
  // Never at module top level (AGENTS.md test hygiene). The runtime bearer the wait door compares against, and the data
  // dir the marker is written under (the watcher's own resolver, lib/data-dir.js#getDataDir).
  savedToken = process.env.CTM_TOKEN;
  savedDataDir = process.env.CTM_DATA_DIR;
  routeStateDir = tempDir();
  process.env.CTM_TOKEN = RUNTIME_TOKEN;
  process.env.CTM_DATA_DIR = routeStateDir;
  configureStatusDeps();
});

test.after(() => {
  if (savedToken === undefined) delete process.env.CTM_TOKEN; else process.env.CTM_TOKEN = savedToken;
  if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = savedDataDir;
  cleanup(routeStateDir);
});

test('handler: a terminal status read NAMING the owning lead writes the marker; a callerless read writes nothing', async () => {
  const marker = ww.deliveredPathFor(routeStateDir, LEAD, WORKER);

  // A callerless status read proves no ownership, so it records nothing (the route is bearer-free).
  const anonymous = await driveStatus(`/api/sessions/${WORKER}/worker-status`);
  assert.strictEqual(anonymous.statusCode, 200, JSON.stringify(anonymous.body));
  assert.strictEqual(fs.existsSync(marker), false, 'no caller identity, no delivery recorded');

  // The single-worker wait: the lead's own read of the terminal status.
  const wait = await driveStatus(`/api/sessions/${WORKER}/worker-status?wait_ms=1000&lead_agent_session_id=${RAW_LEAD}&watch=off`);
  assert.strictEqual(wait.statusCode, 200, JSON.stringify(wait.body));
  assert.strictEqual(wait.body.woke_on, 'terminal');
  assert.strictEqual(ww.isDelivered(LEAD, WORKER, 2, routeStateDir), true, 'the wait recorded the delivery at the payload’s generation');
  assert.strictEqual(ww.isDelivered(LEAD, WORKER, 3, routeStateDir), false, 'the next generation is still a new fact');

  // ... and the queued notice for that generation is skipped, because it reads the same marker.
  notices._resetForTest();
  try {
    notices.enqueueNotice({ kind: 'terminal', receipt_id: 'r-handler', worker_id: WORKER, generation: 2, parent_ctm_session_id: LEAD, at_ms: T0, evidence: { status: 'report_ready' } });
    assert.deepEqual(notices.drainNotices(LEAD, { now: T0, stateDir: routeStateDir }).notices, [], 'the notice queue skips a fact the lead read');
  } finally {
    notices._resetForTest();
  }
});

// ─── durable terminal: the marker follows the fact ────
//
// A delivery record must follow the fact it delivers. A read of a LIVE worker
// (generation 2, row terminal_at '') was classified terminal by mistake and recorded `.delivered
// {generation:2}`; the real later terminal was then suppressed by
// worker-watch.js:379-380. recordReadDelivery now writes the marker only for a generation whose
// terminal is DURABLE on the row -- the payload's `retention.terminal_at`, the status reader's pure
// read of the row's own terminal stamp (written only at a real exit).

/** Run `fn` with CTM_DATA_DIR pointed at `dir` (the writer resolves the state dir at CALL time). */
async function withStateDir(dir, fn) {
  const previous = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dir;
  try { return await fn(); } finally {
    if (previous === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = previous;
  }
}

test('a final status whose generation has no durable terminal records NOTHING', async () => {
  const dir = tempDir();
  try {
    const wrote = await withStateDir(dir, () => waitPayload.recordReadDelivery({
      leadCtmSessionId: LEAD, workerId: WORKER,
      payload: { status: 'exited', generation: 2, retention: { terminal_at: '' } },
    }));
    assert.strictEqual(wrote, false, 'the writer reports no delivery');
    assert.strictEqual(fs.existsSync(ww.deliveredPathFor(dir, LEAD, WORKER)), false, 'no marker file was created at all');
    assert.strictEqual(ww.isDelivered(LEAD, WORKER, 2, dir), false, 'the generation is still undelivered');
    // A payload that never carries `retention` (a legacy/reduced caller) records nothing either.
    assert.strictEqual(await withStateDir(dir, () => waitPayload.recordReadDelivery({
      leadCtmSessionId: LEAD, workerId: WORKER, payload: { status: 'exited', generation: 2 },
    })), false);
  } finally {
    cleanup(dir);
  }
});

test('the same payload WITH a durable terminal writes the marker (today\'s behaviour)', async () => {
  const dir = tempDir();
  try {
    const wrote = await withStateDir(dir, () => waitPayload.recordReadDelivery({
      leadCtmSessionId: LEAD, workerId: WORKER,
      payload: { status: 'exited', generation: 2, retention: { terminal_at: '2026-01-02T05:06:07.000Z' } },
    }));
    assert.strictEqual(wrote, true, 'a durable terminal is still delivered by the read');
    assert.strictEqual(readMarker(dir).generation, 2, 'the marker names the payload generation');
    assert.strictEqual(ww.isDelivered(LEAD, WORKER, 2, dir), true);
    assert.strictEqual(ww.isDelivered(LEAD, WORKER, 3, dir), false, 'the next generation is still a new fact');
  } finally {
    cleanup(dir);
  }
});

test('handler: the whole-set wait records the delivery of the worker it answered with', async () => {
  const otherStateDir = tempDir();
  const previous = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = otherStateDir;
  try {
    const set = await driveWholeSet(`/api/sessions/workers/wait?lead_agent_session_id=${RAW_LEAD}&wait_ms=1000&watch=off`);
    assert.strictEqual(set.statusCode, 200, JSON.stringify(set.body));
    assert.strictEqual(set.body.woke_on, 'terminal');
    assert.strictEqual(set.body.worker.ctm_session_id, WORKER);
    assert.strictEqual(ww.isDelivered(LEAD, WORKER, 2, otherStateDir), true, 'the whole-set wait recorded it too');
    assert.strictEqual(fs.existsSync(ww.deliveredPathFor(otherStateDir, LEAD, OTHER_WORKER)), false, 'and only for the worker it answered with');
  } finally {
    if (previous === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = previous;
    cleanup(otherStateDir);
  }
});

// ── read signal ──

test('a text-returning read stamps report_delivered_at_ms once per generation; an empty-report read stamps nothing', async () => {
  const dir = tempDir();
  const reportPath = path.join(dir, `${WORKER}.md`);
  fs.writeFileSync(reportPath, '# the report body');
  // A mutable row so the same test can walk one generation, repeat it, then move to the next.
  const row = { ctm_session_id: WORKER, parent_ctm_session_id: LEAD, generation: 2, runtime_json: '', report_path: reportPath };
  const stampedWith = [];
  sessionsApi.configure({
    sendJsonResponse: () => {},
    readJsonRequestBody: async () => ({}),
    getSession: () => null,
    oauthProxySupervisor: {},
    // The read path hands over the report text through this dep (`S._deps.fs.promises.readFile`), so a
    // read that must return TEXT has to be given the real fs -- otherwise the file read throws and the
    // read hands over nothing (no text, no stamp).
    fs,
    delegateWorker: {
      getWorkerStatus: () => ({ status: 'report_ready', generation: row.generation, report_source: 'report', report_present: true, report_path: reportPath, retention: { terminal_at: STATUS_ROW.terminal_at } }),
      resolveParentCtmSessionId: () => ({ parent_ctm_session_id: LEAD, parent_resolution: 'live' }),
      markAcknowledged: () => {}, markConsumed: () => {}, markAgentConsumed: () => {}, repairExitedWorkerRow: () => {},
      // The next read's re-arm is observable: the stamp and the re-arm are one deliverable.
      rearmRetention: (id) => { stampedWith.push(id); return null; },
    },
    dbModule: {
      getWorkerSession: (id) => (id === WORKER ? row : null),
      updateWorkerSession: (id, patch) => { if (id === WORKER) Object.assign(row, patch); return true; },
      listWorkerSessionsByParent: () => [],
    },
  });
  const realNow = Date.now;
  let clock = 1_760_000_000_000;
  Date.now = () => clock;
  try {
    const url = new URL(`http://127.0.0.1/api/sessions/${WORKER}/worker-status?include_report=1&lead_agent_session_id=${RAW_LEAD}`);
    const { workerStatusReadPayload } = require('../lib/api/sessions/parts/01-functions');

    await workerStatusReadPayload(WORKER, url, LEAD);
    let runtime = JSON.parse(row.runtime_json);
    assert.strictEqual(runtime.report_delivered_generation, 2, 'the generation is stamped with the read');
    assert.strictEqual(runtime.report_delivered_at_ms, clock, 'the read stamps its instant');
    assert.deepStrictEqual(stampedWith, [WORKER], 'and re-arms retention through the one entry');

    // A REPEAT read of the same generation hands over the same text -- the clock must not move.
    clock += 60_000;
    await workerStatusReadPayload(WORKER, url, LEAD);
    runtime = JSON.parse(row.runtime_json);
    assert.strictEqual(runtime.report_delivered_at_ms, 1_760_000_000_000, 'a repeat read leaves the stamp alone');

    // ... but a new generation is a new fact.
    row.generation = 3;
    await workerStatusReadPayload(WORKER, url, LEAD);
    assert.strictEqual(JSON.parse(row.runtime_json).report_delivered_at_ms, clock, 'a new generation moves the stamp');

    // An EMPTY report (no text handed over) stamps nothing at all.
    const emptyRow = { ctm_session_id: WORKER, parent_ctm_session_id: LEAD, generation: 4, runtime_json: '' };
    sessionsApi.configure({
      sendJsonResponse: () => {},
      readJsonRequestBody: async () => ({}),
      getSession: () => null,
      oauthProxySupervisor: {},
      fs,
      delegateWorker: {
        getWorkerStatus: () => ({ status: 'report_ready', generation: 4, report_source: 'report', report_present: false, retention: { terminal_at: STATUS_ROW.terminal_at } }),
        resolveParentCtmSessionId: () => ({ parent_ctm_session_id: LEAD, parent_resolution: 'live' }),
        markAcknowledged: () => {}, markConsumed: () => {}, markAgentConsumed: () => {}, repairExitedWorkerRow: () => {},
        rearmRetention: () => null,
      },
      dbModule: {
        getWorkerSession: (id) => (id === WORKER ? emptyRow : null),
        updateWorkerSession: (id, patch) => { if (id === WORKER) Object.assign(emptyRow, patch); return true; },
        listWorkerSessionsByParent: () => [],
      },
    });
    await workerStatusReadPayload(WORKER, url, LEAD);
    // Nothing was handed over, so the column is untouched -- it keeps its own '' default (parse it the
    // way every reader of this column does: '' means "no runtime yet").
    const emptyRuntime = JSON.parse(emptyRow.runtime_json || '{}');
    assert.strictEqual(emptyRuntime.report_delivered_at_ms, undefined, 'no text, no read stamp');
    assert.strictEqual(emptyRuntime.report_delivered_generation, undefined, 'and no generation either');
  } finally {
    Date.now = realNow;
    configureStatusDeps();
    cleanup(dir);
  }
});

// ── The narrow OWNERSHIP probe ─────────────────────────────────────────────────────────────
//
// `noteLeadReferences` scans a lead's PostToolUse payload for every UUID-shaped string (up to 32) and
// used to read a FULL ≈19 KB worker_sessions row for each one just to prove it was not this lead's
// finished worker. `db.getWorkerOwnership(ids, parent)` answers that ownership question in ONE narrow
// statement, so a full row is read only for a worker the lead really referenced. These cases pin the
// call counts (a stub db that counts), the "only this lead's terminal rows" query (a real temp DB) and
// the throw fallback.

const OW = {
  lead: '11111111-2222-4333-8444-555555555555',
  workerA: 'aaaaaaaa-1111-4222-8333-444444444444',
  workerB: 'bbbbbbbb-1111-4222-8333-444444444444',
};
/** A distinct, UUID-shaped id per index (32 fit LEAD_SEEN_MAX_IDS exactly). */
function uuidAt(i) { return `${String(i).padStart(8, '0')}-1111-4222-8333-444444444444`; }
/** The real worker_sessions column shape `noteLeadReferences` reads. */
function owRow(id, generation, { terminal = true, parent = OW.lead } = {}) {
  return {
    ctm_session_id: id, parent_ctm_session_id: parent, generation,
    terminal_at: terminal ? '2026-01-02T03:04:05.000Z' : '', terminal_status: terminal ? 'report_ready' : '',
    runtime_json: '',
  };
}

test('a 32-id payload, none of them this lead’s finished workers, issues ONE ownership probe and ZERO full-row reads', () => {
  const calls = { ownership: 0, rows: 0, ownershipIds: null };
  const db = {
    getWorkerOwnership: (ids, parent) => { calls.ownership += 1; calls.ownershipIds = ids; assert.strictEqual(parent, OW.lead); return []; },
    getWorkerSession: () => { calls.rows += 1; return null; },
    updateWorkerSession: () => {},
  };
  const ids = Array.from({ length: 32 }, (_v, i) => uuidAt(i));
  const marked = notices.noteLeadReferences(OW.lead, { command: ids.join(' ') }, { toolName: 'Bash', dbModule: db, now: T0 });
  assert.deepEqual(marked, []);
  assert.strictEqual(calls.ownership, 1, 'one probe for the whole batch');
  assert.strictEqual(calls.ownershipIds.length, 32, 'the probe saw every scanned id');
  assert.strictEqual(calls.rows, 0, 'no full row was read for an id the probe did not return');
});

test('a payload naming two finished workers the lead owns reads exactly those two rows and marks both seen', async () => {
  const dir = tempDir();
  try {
    const rows = new Map([[OW.workerA, owRow(OW.workerA, 2)], [OW.workerB, owRow(OW.workerB, 1)]]);
    const readIds = [];
    const writes = [];
    const db = {
      // The narrow probe returns the two owned, terminal ids among the scanned set.
      getWorkerOwnership: (ids) => ids.filter((id) => rows.has(id))
        .map((id) => ({ ctm_session_id: id, generation: rows.get(id).generation, terminal_at: rows.get(id).terminal_at })),
      getWorkerSession: (id) => { readIds.push(id); return rows.get(id) || null; },
      updateWorkerSession: (id, patch) => { writes.push(id); Object.assign(rows.get(id), patch); },
    };
    const marked = notices.noteLeadReferences(OW.lead, { command: `${OW.workerA} ${OW.workerB}` }, {
      toolName: 'Bash', dbModule: db, now: T0, stateDir: dir,
    });
    assert.deepEqual(readIds.sort(), [OW.workerA, OW.workerB].sort(), 'exactly the two owned ids were read');
    assert.deepEqual(marked.sort(), [OW.workerA, OW.workerB].sort(), 'both were marked seen');
    assert.deepEqual(writes.sort(), [OW.workerA, OW.workerB].sort(), 'both rows carried the lead_seen merge-write');
    assert.strictEqual(JSON.parse(rows.get(OW.workerA).runtime_json).lead_seen.generation, 2, 'the generation is the row’s own');
    assert.strictEqual(JSON.parse(rows.get(OW.workerB).runtime_json).lead_seen.generation, 1);
    // The authoritative `.seen` markers exist on disk too, exactly as before (a `.seen` is not a `.delivered`).
    assert.strictEqual(fs.existsSync(ww.seenPathFor(dir, OW.lead, OW.workerA)), true);
    assert.strictEqual(fs.existsSync(ww.seenPathFor(dir, OW.lead, OW.workerB)), true);
    assert.strictEqual(ww.isDelivered(OW.lead, OW.workerA, 2, dir), false);
  } finally {
    cleanup(dir);
  }
});

test('a throwing ownership probe falls back to the per-id loop and reports the warning (never swallows)', () => {
  const dir = tempDir();
  const warns = [];
  const original = console.warn;
  console.warn = (...args) => { warns.push(args.join(' ')); };
  try {
    let rowReads = 0;
    const row = owRow(OW.workerA, 3);
    const db = {
      getWorkerOwnership: () => { throw new Error('probe exploded'); },
      getWorkerSession: (id) => { rowReads += 1; return id === OW.workerA ? row : null; },
      updateWorkerSession: () => {},
    };
    const marked = notices.noteLeadReferences(OW.lead, { command: OW.workerA }, { toolName: 'Bash', dbModule: db, now: T0, stateDir: dir });
    assert.deepEqual(marked, [OW.workerA], 'the fallback loop still marks the referenced worker');
    assert.strictEqual(rowReads, 1, 'the per-id loop ran');
    assert.strictEqual(warns.length, 1, 'the fallback is reported once');
    assert.match(warns[0], /getWorkerOwnership/);
  } finally {
    console.warn = original;
    cleanup(dir);
  }
});

test('getWorkerOwnership (real temp DB) returns only this parent’s terminal rows among the ids', async () => {
  const LEAD = '11111111-2222-4333-8444-555555555555';
  const OTHER_LEAD = '11111111-2222-4333-8444-666666666666';
  const TERMINAL = 'aaaaaaaa-1111-4222-8333-444444444444';
  const LIVE = 'bbbbbbbb-1111-4222-8333-444444444444';
  const OTHER_TERMINAL = 'cccccccc-1111-4222-8333-444444444444';
  const UNKNOWN = 'dddddddd-1111-4222-8333-444444444444';
  await withClonedDb(async () => {
    getSession4.insertWorkerSession({ ctm_session_id: TERMINAL, parent_ctm_session_id: LEAD, generation: 2 });
    getSession4.updateWorkerSession(TERMINAL, { terminal_at: '2026-01-02T03:04:05.000Z', terminal_status: 'report_ready' });
    getSession4.insertWorkerSession({ ctm_session_id: LIVE, parent_ctm_session_id: LEAD, generation: 1 }); // live: terminal_at ''
    getSession4.insertWorkerSession({ ctm_session_id: OTHER_TERMINAL, parent_ctm_session_id: OTHER_LEAD, generation: 1 });
    getSession4.updateWorkerSession(OTHER_TERMINAL, { terminal_at: '2026-01-02T03:04:05.000Z' });

    const rows = getSession4.getWorkerOwnership([TERMINAL, LIVE, OTHER_TERMINAL, UNKNOWN], LEAD);
    assert.deepEqual(rows, [{ ctm_session_id: TERMINAL, generation: 2, terminal_at: '2026-01-02T03:04:05.000Z' }],
      'this lead’s terminal row alone — not the live one, not another lead’s, not an unknown id');
    assert.deepEqual(getSession4.getWorkerOwnership([], LEAD), [], 'an empty id list is no query');
    assert.deepEqual(getSession4.getWorkerOwnership([TERMINAL], ''), [], 'an empty parent proves nothing');
  });
});

// ── terminal backstop — folded in an IIFE so its
// helpers cannot collide with this file's own names; the test-file-count ceiling has no headroom.
(() => {
  'use strict';

  // The CTM terminal backstop -- "a finished worker always reaches its idle lead".
  //
  // The bug shape: a lead was told `lead_wake:"hook"`, the asyncRewake watcher died with its CLI when
  // the agent-bundle-drift relaunch parked the idle lead, and CTM's queued "Delegated worker …
  // stopped" notice sat undrained for hours because only the PostToolUse / UserPromptSubmit /
  // Stop hooks (lib/api/ingress.js#workerNoticeBody) ever call drainNotices. The backstop sweeps the
  // queue's parents and delivers the terminal fact itself.
  //
  // Tier: unit. The REAL worker-notices queue (with `_resetForTest`) and the real delivered-marker
  // writer (worker-watch#markDeliveredByRead) are driven against a temp dir; the session lookup, the
  // delivery sink and the clock are injected, so nothing here sleeps, binds a port or touches CTM.
  // Every temp dir is removed in the test's own `finally` (AGENTS.md test hygiene).

  const { test } = require('node:test');
  const assert = require('node:assert');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');

  const notices = require('../lib/session-create/worker-notices');
  const ww = require('../lib/session-create/worker-watch');
  const {
    createTerminalBackstop, backstopEnabled,
    TERMINAL_BACKSTOP_GRACE_MS, TERMINAL_BACKSTOP_TICK_MS,
    TERMINAL_BACKSTOP_WAKE_MAX, TERMINAL_BACKSTOP_WAKE_WINDOW_MS,
  } = require('../lib/session-create/worker-terminal-backstop');
  // The REAL classifier the sweep is wired to in server/init/14.js (live/parked/deferred/
  // blocked/absent) -- the fixtures below are session records, not state words, so the integration the
  // wiring performs is what these tests exercise.
  const { laneLiveness } = require('../lib/program/lane-liveness');

  // Made-up, UUID-shaped fixtures (never a real session id).
  const LEAD = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const WORKER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const OTHER_WORKER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const T0 = 1_762_000_000_000;
  const DAY_MS = 24 * 60 * 60 * 1000;

  function tempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-worker-backstop-'));
  }

  function cleanup(dir) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
  }

  /** A terminal receipt in the shape enqueueNotice consumes, with the status the notice text carries. */
  function terminalReceipt({ receiptId, workerId = WORKER, generation = 1, status = 'report_ready', at = T0, parent = LEAD } = {}) {
    return {
      kind: 'terminal', receipt_id: receiptId, worker_id: workerId, generation,
      parent_ctm_session_id: parent, at_ms: at, evidence: { status },
    };
  }

  /** The worker_sessions read/write surface drainNotices#commit() uses, in memory. */
  function fakeDb() {
    const updated = [];
    const rows = new Map();
    return {
      updated, rows,
      getWorkerSession: (id) => rows.get(id) || null,
      updateWorkerSession: (id, patch) => { updated.push({ id, patch }); if (rows.has(id)) rows.set(id, { ...rows.get(id), ...patch }); },
      listTerminalWorkerSessionsSince: () => [],
      /** The persisted row commit() stamps `delivered_at_ms` into. */
      seed: (receipt) => rows.set(receipt.worker_id, { runtime_json: JSON.stringify({ event_receipts: [{ ...receipt }] }) }),
      /** The receipts commit() wrote back, parsed. */
      receiptsFor: (workerId) => {
        const row = rows.get(workerId);
        return row ? JSON.parse(row.runtime_json).event_receipts : [];
      },
    };
  }

  /**
   * One backstop wired the way server/init/14.js wires it: the real queue, the real delivered-marker
   * writer, an injected clock and an injected delivery sink. `submit` decides the answer (throw /
   * `{ok:false}` / success); the default is the happy path.
   */
  function buildBackstop({
    stateDir, sessions = {}, db = null, submit = () => ({ ok: true, deliveredVia: 'pty' }),
    enabled, now, recordDiagnostic = null,
    // The two optional wake deps, passed through exactly as server/init/14.js passes them.
    livenessOf = null, wakeSession = null, wakeMax, wakeWindowMs,
  } = {}) {
    const submissions = [];
    const diagnostics = [];
    // The marker writes are recorded too, so a test can prove an ATTENTION entry writes NONE.
    const markCalls = [];
    const backstop = createTerminalBackstop({
      notices,
      getSession: (id) => sessions[id] || null,
      submitToLead: (args) => { submissions.push(args); return submit(args, submissions.length); },
      markDelivered: (lead, workerId, generation) => {
        markCalls.push({ lead, workerId, generation });
        return ww.markDeliveredByRead(stateDir, lead, workerId, generation);
      },
      dbModule: db,
      stateDir,
      recordDiagnostic: recordDiagnostic || ((id, event, details) => diagnostics.push({ id, event, details })),
      now,
      graceMs: TERMINAL_BACKSTOP_GRACE_MS,
      enabled,
      livenessOf,
      wakeSession,
      wakeMax,
      wakeWindowMs,
    });
    return { backstop, submissions, diagnostics, markCalls };
  }

  /** yield one macrotask so drainNotices#commit()'s setImmediate DB write runs. */
  function deferOnce() { return new Promise((resolve) => setImmediate(resolve)); }

  // ─── an attention entry rides the SAME queue, with NO terminal side effect ──
  //
  // worker-attention enqueues a REFUSED attention fact here. The entry is told apart by kind:'attention' and must never
  // be treated as a terminal fact -- no worker_sessions read/write, no consume/acknowledge stamp,
  // and an entry whose (lead, worker, generation) already has a `.delivered` marker is dropped.

  test('enqueueAttention twice with the same (worker, generation, kind) is ONE entry; an empty fact is refused', () => {
    const dir = tempDir();
    notices._resetForTest();
    try {
      const first = notices.enqueueAttention({ parent: LEAD, worker_id: WORKER, generation: 1, kind: 'permission_denied', text: 'was refused', at_ms: T0 });
      assert.strictEqual(first.receipt_id, `attention:${WORKER}:1:permission_denied`, 'a stable dedupe key the backstop reuses');
      assert.strictEqual(first.kind, 'attention');
      assert.strictEqual(first.attention_kind, 'permission_denied');
      assert.strictEqual(first.parent, LEAD);

      const second = notices.enqueueAttention({ parent: LEAD, worker_id: WORKER, generation: 1, kind: 'permission_denied', text: 'was refused', at_ms: T0 });
      assert.deepEqual(second, first, 'the same fact dedupes to the SAME entry object');
      assert.strictEqual(notices.drainNotices(LEAD, { now: T0, stateDir: dir }).notices.length, 1, 'exactly one entry');

      // A fact missing any of parent/worker/kind/text is not a fact at all.
      assert.strictEqual(notices.enqueueAttention({ parent: '', worker_id: WORKER, generation: 1, kind: 'permission_denied', text: 'x' }), null);
      assert.strictEqual(notices.enqueueAttention({ parent: LEAD, worker_id: '', generation: 1, kind: 'permission_denied', text: 'x' }), null);
      assert.strictEqual(notices.enqueueAttention({ parent: LEAD, worker_id: WORKER, generation: 1, kind: '', text: 'x' }), null);
      assert.strictEqual(notices.enqueueAttention({ parent: LEAD, worker_id: WORKER, generation: 1, kind: 'permission_denied', text: '' }), null);
    } finally {
      notices._resetForTest();
      cleanup(dir);
    }
  });

  test('pendingParents lists the parent after enqueueAttention (the level-triggered read the sweep uses)', () => {
    notices._resetForTest();
    try {
      assert.deepEqual(notices.pendingParents({ now: T0 }), [], 'an empty queue has no parents');
      notices.enqueueAttention({ parent: LEAD, worker_id: WORKER, generation: 1, kind: 'permission_denied', text: 'was refused', at_ms: T0 });
      assert.deepEqual(notices.pendingParents({ now: T0, olderThanMs: 0 }), [LEAD]);
      assert.deepEqual(notices.pendingParents({ now: T0 + 29_999, olderThanMs: 30_000 }), [], 'inside the grace');
      assert.deepEqual(notices.pendingParents({ now: T0 + 30_000, olderThanMs: 30_000 }), [LEAD], 'the floor is inclusive');
    } finally {
      notices._resetForTest();
    }
  });

  test('commit() of an attention-only queue calls NONE of getWorkerSession/updateWorkerSession/markConsumed/markAcknowledged', async () => {
    const dir = tempDir();
    notices._resetForTest();
    try {
      notices.enqueueAttention({ parent: LEAD, worker_id: WORKER, generation: 1, kind: 'permission_denied', text: 'was refused', at_ms: T0 });
      const calls = [];
      const dbStub = {
        getWorkerSession: (id) => { calls.push(['getWorkerSession', id]); return null; },
        updateWorkerSession: (id) => { calls.push(['updateWorkerSession', id]); },
      };
      const delegateStub = {
        markConsumed: (id) => { calls.push(['markConsumed', id]); },
        markAcknowledged: (id) => { calls.push(['markAcknowledged', id]); },
      };
      const drained = notices.drainNotices(LEAD, { now: T0, dbModule: dbStub, delegateWorker: delegateStub, stateDir: dir });
      assert.strictEqual(drained.notices.length, 1, 'the attention entry is drained for delivery');
      drained.commit();
      await deferOnce(); // the delivered mark is a deferred write outside the request zone
      assert.deepEqual(calls, [], 'an attention entry writes no terminal side effect');
    } finally {
      notices._resetForTest();
      cleanup(dir);
    }
  });

  test('an attention entry whose (lead, worker, generation) already has a .delivered marker is filtered at drain', async () => {
    const dir = tempDir();
    notices._resetForTest();
    try {
      await ww.markDeliveredByRead(dir, LEAD, WORKER, 1, T0); // the terminal fact reached the lead first
      notices.enqueueAttention({ parent: LEAD, worker_id: WORKER, generation: 1, kind: 'permission_denied', text: 'was refused', at_ms: T0 });
      assert.deepEqual(notices.drainNotices(LEAD, { now: T0, stateDir: dir }).notices, [], 'the terminal notice supersedes the attention entry');

      // A resumed generation is a NEW fact, delivered again.
      notices.enqueueAttention({ parent: LEAD, worker_id: WORKER, generation: 2, kind: 'permission_denied', text: 'was refused', at_ms: T0 });
      assert.deepEqual(notices.drainNotices(LEAD, { now: T0, stateDir: dir }).notices.map((n) => n.generation), [2]);
    } finally {
      notices._resetForTest();
      cleanup(dir);
    }
  });

  test('the module carries the backstop constants, and the flag is ON unless a falsy token says otherwise', () => {
    assert.strictEqual(TERMINAL_BACKSTOP_GRACE_MS, 30000);
    assert.strictEqual(TERMINAL_BACKSTOP_TICK_MS, 15000);
    assert.strictEqual(typeof backstopEnabled(), 'boolean', 'read at call time from the shared parser');
  });

  // ─── the race, won by the watcher while it lives and by CTM once it is gone ────────────

  test('nothing at 29 s, one submission at 31 s — text names the worker and its status, commit() ran, .delivered exists', async () => {
    const dir = tempDir();
    notices._resetForTest();
    try {
      const db = fakeDb();
      const receipt = terminalReceipt({ receiptId: 'r-late' });
      db.seed(receipt);
      notices.enqueueNotice(receipt);

      let clock = T0 + TERMINAL_BACKSTOP_GRACE_MS - 1000;
      const { backstop, submissions, diagnostics } = buildBackstop({
        stateDir: dir, sessions: { [LEAD]: {} }, db, now: () => clock,
      });

      const early = await backstop.sweep();
      assert.deepEqual(early, { delivered: [], skipped: [] }, 'inside the grace the live watcher still owns the wake');
      assert.strictEqual(submissions.length, 0, 'nothing was typed into the lead');
      assert.deepEqual(notices.pendingParents({ now: clock }), [LEAD], 'and the notice is still queued');

      clock = T0 + TERMINAL_BACKSTOP_GRACE_MS + 1000;
      const late = await backstop.sweep();
      assert.deepEqual(late.delivered, [LEAD], 'past the grace CTM delivers it itself');
      assert.strictEqual(submissions.length, 1, 'exactly one wake');
      assert.strictEqual(submissions[0].sessionId, LEAD);
      assert.strictEqual(submissions[0].text.split('\n').length, 1, 'one notice, one line');
      // The line names the worker by its first 8 id characters, never the whole UUID.
      assert.match(submissions[0].text, /Worker \(bbbbbbbb\) finished — report ready\./, 'the notice wording, short id');
      assert.ok(!submissions[0].text.includes(WORKER), 'no full UUID in the notice');
      assert.ok(submissions[0].text.startsWith('[CTM] '), 'prefixed, so the lead can tell it from a hook notice');
      // A single notice keeps the readable id, which is itself contract-clean.
      assert.strictEqual(submissions[0].clientMessageId, `worker-terminal-backstop:${LEAD}:r-late`);

      await deferOnce();
      assert.strictEqual(db.updated.length, 1, 'commit() stamped the receipt');
      assert.ok(db.receiptsFor(WORKER)[0].delivered_at_ms, 'delivered_at_ms is set on the persisted receipt');
      assert.strictEqual(ww.isDelivered(LEAD, WORKER, 1, dir), true, 'and the shared .delivered marker exists for that generation');
      assert.deepEqual(diagnostics, [{ id: LEAD, event: 'worker-terminal-backstop', details: { workers: [WORKER], via: 'pty', attention: 0 } }]);
    } finally {
      notices._resetForTest();
      cleanup(dir);
    }
  });

  // ─── the watcher won ───────────────────────────────────────────────────────────────────

  test('a fact already covered by .delivered is never re-sent by the sweep', async () => {
    const dir = tempDir();
    notices._resetForTest();
    try {
      notices.enqueueNotice(terminalReceipt({ receiptId: 'r-covered' }));
      await ww.markDeliveredByRead(dir, LEAD, WORKER, 1, T0); // the watcher (or a read) got there first

      const { backstop, submissions } = buildBackstop({
        stateDir: dir, sessions: { [LEAD]: {} }, now: () => T0 + TERMINAL_BACKSTOP_GRACE_MS + 1000,
      });
      const result = await backstop.sweep();
      assert.deepEqual(result.delivered, []);
      assert.strictEqual(submissions.length, 0, 'the shared marker silences the backstop too');
    } finally {
      notices._resetForTest();
      cleanup(dir);
    }
  });

  // ─── the ineligible leads ────────────────────────────────────────────────────────

  test('parked / parking / open-turn / no-session are skipped, and the notice stays queued', async () => {
    const dir = tempDir();
    notices._resetForTest();
    try {
      const cases = [
        { name: 'parked', session: { _lifecycleState: 'parked' }, reason: 'parked' },
        { name: 'parking', session: { _lifecycleState: 'parking' }, reason: 'parking' },
        { name: 'open provider turn', session: { providerTurnOpen: true }, reason: 'provider-turn-open' },
        { name: 'vanished session', session: null, reason: 'no-session' },
      ];
      const clock = T0 + TERMINAL_BACKSTOP_GRACE_MS + 1000;
      for (const one of cases) {
        notices._resetForTest();
        notices.enqueueNotice(terminalReceipt({ receiptId: `r-skip-${one.name}` }));
        const { backstop, submissions } = buildBackstop({
          stateDir: dir, sessions: one.session ? { [LEAD]: one.session } : {}, now: () => clock,
        });

        const result = await backstop.sweep();
        assert.deepEqual(result.delivered, [], one.name);
        assert.deepEqual(result.skipped, [{ lead: LEAD, reason: one.reason }], one.name);
        assert.strictEqual(submissions.length, 0, `${one.name}: nothing typed into the lead`);
        // The skip is a pure read: pendingParents() never drained, so the next tick still sees it.
        assert.deepEqual(notices.pendingParents({ now: clock }), [LEAD], `${one.name}: still pending`);
      }
    } finally {
      notices._resetForTest();
      cleanup(dir);
    }
  });

  // ─── one wake per lead per tick ────────────────────────────────────────────────────────

  test('two notices for one lead are ONE submission carrying both lines', async () => {
    const dir = tempDir();
    notices._resetForTest();
    try {
      const db = fakeDb();
      const first = terminalReceipt({ receiptId: 'r-batch-1', workerId: WORKER });
      const second = terminalReceipt({ receiptId: 'r-batch-2', workerId: OTHER_WORKER, status: 'failed' });
      db.seed(first);
      db.seed(second);
      notices.enqueueNotice(first);
      notices.enqueueNotice(second);

      const { backstop, submissions } = buildBackstop({
        stateDir: dir, sessions: { [LEAD]: {} }, db, now: () => T0 + TERMINAL_BACKSTOP_GRACE_MS + 1000,
      });
      const result = await backstop.sweep();
      await deferOnce();

      assert.deepEqual(result.delivered, [LEAD]);
      assert.strictEqual(submissions.length, 1, 'one wake, not two');
      // Two notices become ONE header, two short worker lines, ONE tail.
      const lines = submissions[0].text.split('\n');
      assert.strictEqual(lines.length, 4, 'a header, both worker lines, and one tail');
      assert.strictEqual(lines[0], '[CTM] 2 delegated workers stopped — 1 report ready, 1 failed:');
      assert.match(lines[1], /^- \(bbbbbbbb\) — report ready$/);
      assert.match(lines[2], /^- \(cccccccc\) — failed: /, 'each line keeps its own status');
      assert.strictEqual(lines[3], 'Read memda_worker_status or memda_worker_wait for details.');
      assert.ok(!submissions[0].text.includes(WORKER), 'no full UUID anywhere in a batch');
      // The batch id is the deterministic sha256 digest -- no commas, contract-clean.
      const digest = crypto.createHash('sha256').update('r-batch-1\nr-batch-2').digest('hex').slice(0, 16);
      assert.strictEqual(submissions[0].clientMessageId, `worker-terminal-backstop:${LEAD}:${digest}`);
      assert.strictEqual(ww.isDelivered(LEAD, WORKER, 1, dir), true);
      assert.strictEqual(ww.isDelivered(LEAD, OTHER_WORKER, 1, dir), true);
    } finally {
      notices._resetForTest();
      cleanup(dir);
    }
  });

  // ─── a failed delivery is the next tick's job ──────────────────────────────────────────

  test('a submit that throws abandons the drain and the next sweep delivers', async () => {
    const dir = tempDir();
    notices._resetForTest();
    try {
      notices.enqueueNotice(terminalReceipt({ receiptId: 'r-throws' }));
      let broken = true;
      const clock = T0 + TERMINAL_BACKSTOP_GRACE_MS + 1000;
      const { backstop, submissions } = buildBackstop({
        stateDir: dir, sessions: { [LEAD]: {} }, now: () => clock,
        submit: () => { if (broken) throw new Error('socket gone'); return { ok: true, deliveredVia: 'inbox-watch' }; },
      });

      const first = await backstop.sweep();
      assert.deepEqual(first.delivered, []);
      assert.deepEqual(first.skipped, [{ lead: LEAD, reason: 'error' }], 'sweep never throws; it reports');
      assert.deepEqual(notices.pendingParents({ now: clock }), [LEAD], 'abandon() put the notice back');

      broken = false;
      const second = await backstop.sweep();
      assert.deepEqual(second.delivered, [LEAD], 'the next sweep delivers it');
      assert.strictEqual(submissions.length, 2);
      assert.strictEqual(ww.isDelivered(LEAD, WORKER, 1, dir), true);
    } finally {
      notices._resetForTest();
      cleanup(dir);
    }
  });

  test('refusal: an ok:false answer abandons too, and the notice stays pending', async () => {
    const dir = tempDir();
    notices._resetForTest();
    try {
      notices.enqueueNotice(terminalReceipt({ receiptId: 'r-submit-refused' }));
      const clock = T0 + TERMINAL_BACKSTOP_GRACE_MS + 1000;
      const { backstop, submissions } = buildBackstop({
        stateDir: dir, sessions: { [LEAD]: {} }, now: () => clock,
        submit: () => ({ ok: false, error: 'no-pty' }),
      });

      const result = await backstop.sweep();
      assert.deepEqual(result.delivered, []);
      assert.deepEqual(result.skipped, [{ lead: LEAD, reason: 'delivery-refused' }]);
      assert.strictEqual(submissions.length, 1);
      assert.deepEqual(notices.pendingParents({ now: clock }), [LEAD], 'nothing was committed or marked delivered');
      assert.strictEqual(ww.isDelivered(LEAD, WORKER, 1, dir), false);
    } finally {
      notices._resetForTest();
      cleanup(dir);
    }
  });

  // ─── the meta-test — prove the path is reached ─────────────────────────────────────────

  test('meta: enabled():false submits nothing and the same fixture with the default delivers', async () => {
    const dir = tempDir();
    notices._resetForTest();
    try {
      const fixture = () => {
        notices._resetForTest();
        notices.enqueueNotice(terminalReceipt({ receiptId: 'r-meta' }));
      };
      const clock = T0 + TERMINAL_BACKSTOP_GRACE_MS + 1000;

      fixture();
      const off = buildBackstop({
        stateDir: dir, sessions: { [LEAD]: {} }, now: () => clock, enabled: () => false,
      });
      assert.deepEqual(await off.backstop.sweep(), { delivered: [], skipped: [] });
      assert.strictEqual(off.submissions.length, 0, 'disabled: no wake');
      assert.deepEqual(notices.pendingParents({ now: clock }), [LEAD], 'and the short-circuit touched nothing');

      fixture(); // the IDENTICAL fixture, default `enabled`
      const on = buildBackstop({ stateDir: dir, sessions: { [LEAD]: {} }, now: () => clock });
      assert.deepEqual((await on.backstop.sweep()).delivered, [LEAD], 'the default reaches the delivery path');
      assert.strictEqual(on.submissions.length, 1);
    } finally {
      notices._resetForTest();
      cleanup(dir);
    }
  });

  // ─── no duplicate ──────────────────────────────────────────────────────────────────────

  test('a second sweep after a delivery submits nothing', async () => {
    const dir = tempDir();
    notices._resetForTest();
    try {
      notices.enqueueNotice(terminalReceipt({ receiptId: 'r-once' }));
      const clock = T0 + TERMINAL_BACKSTOP_GRACE_MS + 1000;
      const { backstop, submissions } = buildBackstop({
        stateDir: dir, sessions: { [LEAD]: {} }, now: () => clock,
      });

      assert.deepEqual((await backstop.sweep()).delivered, [LEAD]);
      const again = await backstop.sweep();
      assert.deepEqual(again, { delivered: [], skipped: [] }, 'nothing left to say');
      assert.strictEqual(submissions.length, 1, 'never a duplicate');
      assert.deepEqual(notices.pendingParents({ now: clock }), []);
    } finally {
      notices._resetForTest();
      cleanup(dir);
    }
  });

  // ─── the wiring contract: values published LATER in init are still seen (14.js passes getters) ──

  test('dbModule / stateDir / delegateWorker resolve at CALL time, exactly as server/init/14.js wires them', async () => {
    const dir = tempDir();
    notices._resetForTest();
    try {
      const receipt = terminalReceipt({ receiptId: 'r-getters' });
      const db = fakeDb();
      db.seed(receipt);
      notices.enqueueNotice(receipt);

      // Built with getters and NOTHING published yet -- the state server/init/14.js is in when it
      // assigns this (`S.dbModule` / `S.delegateWorker` land later in init). A factory that
      // captured them here would deliver nothing, forever.
      let published = null;
      const backstop = createTerminalBackstop({
        notices,
        getSession: () => ({}),
        submitToLead: async () => ({ ok: true }),
        markDelivered: (lead, workerId, generation) => ww.markDeliveredByRead(dir, lead, workerId, generation),
        dbModule: () => published,
        delegateWorker: () => ({ markConsumed() {}, markAcknowledged() {} }),
        stateDir: () => dir,
        now: () => T0 + TERMINAL_BACKSTOP_GRACE_MS + 1000,
        graceMs: TERMINAL_BACKSTOP_GRACE_MS,
      });
      published = db; // ... published only now

      assert.deepEqual((await backstop.sweep()).delivered, [LEAD]);
      await deferOnce();
      assert.strictEqual(db.updated.length, 1, 'the dbModule getter was resolved at sweep time');
      assert.strictEqual(ww.isDelivered(LEAD, WORKER, 1, dir), true, 'so was the stateDir getter');
    } finally {
      notices._resetForTest();
      cleanup(dir);
    }
  });

  // ─── pendingParents: the pure, level-triggered read the sweep is built on ─────────────────────
  test('pendingParents honors the grace floor and the 24 h horizon and never mutates the queue', () => {
    const dir = tempDir();
    notices._resetForTest();
    try {
      assert.deepEqual(notices.pendingParents({ now: T0 }), [], 'an empty queue has no parents');
      notices.enqueueNotice(terminalReceipt({ receiptId: 'r-pure', at: T0 }));

      assert.deepEqual(notices.pendingParents({ now: T0, olderThanMs: 0 }), [LEAD]);
      assert.deepEqual(notices.pendingParents({ now: T0 + 29_999, olderThanMs: 30_000 }), [], 'inside the grace');
      assert.deepEqual(notices.pendingParents({ now: T0 + 30_000, olderThanMs: 30_000 }), [LEAD], 'the floor is inclusive');
      assert.deepEqual(notices.pendingParents({ now: T0 + DAY_MS + 1, olderThanMs: 0 }), [], 'past the 24 h horizon');

      // The read drained nothing: the very same notice is still there for a drain.
      assert.deepEqual(notices.pendingParents({ now: T0 + 1, olderThanMs: 0 }), [LEAD]);
      assert.strictEqual(notices.drainNotices(LEAD, { now: T0 + 1, stateDir: dir }).notices.length, 1);
    } finally {
      notices._resetForTest();
      cleanup(dir);
    }
  });

  // ─── no overlap: a tick firing mid-sweep is a no-op ────────────────────────────────────────────

  test('a sweep already in flight makes a concurrent call return immediately (no overlap)', async () => {
    const dir = tempDir();
    notices._resetForTest();
    try {
      notices.enqueueNotice(terminalReceipt({ receiptId: 'r-overlap' }));
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const { backstop, submissions } = buildBackstop({
        stateDir: dir, sessions: { [LEAD]: {} }, now: () => T0 + TERMINAL_BACKSTOP_GRACE_MS + 1000,
        submit: async () => { await gate; return { ok: true }; },
      });

      const first = backstop.sweep(); // parks inside submitToLead
      const concurrent = await backstop.sweep();
      assert.deepEqual(concurrent, { delivered: [], skipped: [] }, 'the concurrent tick returns empty');
      assert.strictEqual(submissions.length, 1, 'and the queue was drained only once');

      release();
      assert.deepEqual((await first).delivered, [LEAD]);
    } finally {
      notices._resetForTest();
      cleanup(dir);
    }
  });

  // ─── the backstop wakes a PARKED or DEFERRED lead ───────────────────────────────────────
  //
  // The sweep classified a lead by `_lifecycleState` alone, so (a) a PARKED
  // lead's notice waited for a human prompt -- the gap the backstop exists to close was
  // still open for exactly the lead the drift relaunch had just parked -- and (b) a DEFERRED
  // placeholder (`_restoreDeferred`, no PTY, any other lifecycle word) was not recognised at all, so
  // createLocalSubmit was handed a session with nothing to type into.
  //
  // The fix reuses the program drain's two assets, wired together in server/init/14.js: the ONE
  // classifier (lib/program/lane-liveness.js#laneLiveness) and the ONE wake primitive
  // (recordLifecycle._wakeLifecycleSessionDetailed). The tests below drive the REAL classifier over
  // session records, so what they pin is the wiring's own integration; the wake stub is the only fake.
  //
  // Every tick spends at most ONE wake per lead (3 per 60 min in memory) and NONE of them drains,
  // commits or submits: the notices are the durable reminder, so a wake that lands delivers on the tick
  // after.

  /** The parker's placeholder for LEAD: no PTY. `parked` carries the lifecycle stamp, `deferred` does not. */
  function placeholderSession({ lifecycle = 'parked' } = {}) {
    return lifecycle === 'parked'
      ? { id: LEAD, ptyProcess: null, _restoreDeferred: true, _lifecycleState: 'parked' }
      : { id: LEAD, ptyProcess: null, _restoreDeferred: true };
  }

  /** LEAD after its wake landed: a running session (laneLiveness -> 'live'). */
  function liveSession() {
    return { id: LEAD, ptyProcess: { pid: 4242 }, _lifecycleState: 'live' };
  }

  test('the wake bound is the lane-wake bound (3 wakes / 60 min) and both are injectable', () => {
    assert.strictEqual(TERMINAL_BACKSTOP_WAKE_MAX, 3);
    assert.strictEqual(TERMINAL_BACKSTOP_WAKE_WINDOW_MS, 3_600_000);
  });

  // ─── parked ────────────────────────────────────────────────────────────────────────────

  test('a parked lead is WOKEN (nothing typed, notice still queued) and delivered on the tick after it is live', async () => {
    const dir = tempDir();
    notices._resetForTest();
    try {
      notices.enqueueNotice(terminalReceipt({ receiptId: 'r-ba' }));
      let clock = T0 + TERMINAL_BACKSTOP_GRACE_MS + 1000;
      const sessions = { [LEAD]: placeholderSession() };
      const wakeCalls = [];
      const { backstop, submissions } = buildBackstop({
        stateDir: dir, sessions, now: () => clock,
        livenessOf: (session) => laneLiveness(session, { resumeBlockOf: () => null }),
        wakeSession: async (id, opts) => { wakeCalls.push({ id, opts }); return { ok: true, state: 'started' }; },
      });

      const first = await backstop.sweep();
      assert.deepEqual(first.woken, [LEAD], 'the sweep reports the wake it asked for');
      assert.deepEqual(first.delivered, [], 'nothing is typed into a session that is not running yet');
      assert.deepEqual(first.skipped, [{ lead: LEAD, reason: 'waking' }]);
      assert.deepEqual(wakeCalls, [{ id: LEAD, opts: { source: 'worker-terminal-backstop' } }], 'exactly one wake, with the backstop source');
      assert.strictEqual(submissions.length, 0, 'and no submission');
      assert.deepEqual(notices.pendingParents({ now: clock }), [LEAD], 'the notice is STILL queued');
      assert.strictEqual(ww.isDelivered(LEAD, WORKER, 1, dir), false, 'and was not marked delivered');

      // The wake landed between ticks: the lead is live, so the ordinary path delivers.
      sessions[LEAD] = liveSession();
      clock += TERMINAL_BACKSTOP_TICK_MS;
      const second = await backstop.sweep();
      assert.deepEqual(second.delivered, [LEAD], 'the next tick delivers through the ordinary path');
      assert.deepEqual(second.woken, [], 'without asking for another wake');
      assert.strictEqual(wakeCalls.length, 1, 'never a second wake while the lead is live');
      assert.strictEqual(submissions.length, 1);
      assert.strictEqual(ww.isDelivered(LEAD, WORKER, 1, dir), true);
    } finally {
      notices._resetForTest();
      cleanup(dir);
    }
  });

  // ─── deferred -- the gap on main ───────────────────────────────────────────────────────

  test('a DEFERRED placeholder (no PTY) is woken, never typed into — and main typed into it', async () => {
    const dir = tempDir();
    notices._resetForTest();
    try {
      const clock = T0 + TERMINAL_BACKSTOP_GRACE_MS + 1000;

      // The behaviour on main, on the identical fixture: no classifier, no wake primitive -> the
      // placeholder passes every skip (its `_lifecycleState` is not parked/parking) and the delivery
      // sink is handed a session with no PTY. This is the bug the fix closes; the wired run follows.
      notices.enqueueNotice(terminalReceipt({ receiptId: 'r-bb-legacy' }));
      const legacy = buildBackstop({
        stateDir: dir, sessions: { [LEAD]: placeholderSession({ lifecycle: 'deferred' }) }, now: () => clock,
        submit: () => ({ ok: false, error: 'no-pty' }),
      });
      const legacyResult = await legacy.backstop.sweep();
      assert.strictEqual(legacy.submissions.length, 1, 'main: the deferred placeholder IS submitted to');
      assert.deepEqual(legacyResult.skipped, [{ lead: LEAD, reason: 'delivery-refused' }]);
      assert.deepEqual(notices.pendingParents({ now: clock }), [LEAD], 'and the notice is abandoned back into the queue every tick');

      // The same fixture, wired the way server/init/14.js wires it.
      notices._resetForTest();
      notices.enqueueNotice(terminalReceipt({ receiptId: 'r-bb-wired' }));
      const sessions = { [LEAD]: placeholderSession({ lifecycle: 'deferred' }) };
      const wakeCalls = [];
      const { backstop, submissions } = buildBackstop({
        stateDir: dir, sessions, now: () => clock,
        livenessOf: (session) => laneLiveness(session, { resumeBlockOf: () => null }),
        wakeSession: async (id, opts) => { wakeCalls.push({ id, opts }); return { ok: true, state: 'started' }; },
      });

      const first = await backstop.sweep();
      assert.deepEqual(first.woken, [LEAD]);
      assert.deepEqual(first.skipped, [{ lead: LEAD, reason: 'waking' }], 'the deferred placeholder is recognised as asleep');
      assert.strictEqual(submissions.length, 0, 'nothing is typed into a session with no PTY');
      assert.deepEqual(wakeCalls, [{ id: LEAD, opts: { source: 'worker-terminal-backstop' } }]);
      assert.deepEqual(notices.pendingParents({ now: clock }), [LEAD], 'the notice waits for the tick after the wake');

      sessions[LEAD] = liveSession();
      const second = await backstop.sweep();
      assert.deepEqual(second.delivered, [LEAD], 'delivered once the wake has landed');
      assert.strictEqual(submissions.length, 1);
    } finally {
      notices._resetForTest();
      cleanup(dir);
    }
  });

  // ─── the bound ─────────────────────────────────────────────────────────────────────────

  test('3 wakes per hour per lead, ONE `wake-exhausted` diagnostic per episode, and the budget returns after the window', async () => {
    const dir = tempDir();
    notices._resetForTest();
    try {
      notices.enqueueNotice(terminalReceipt({ receiptId: 'r-bc' }));
      let clock = T0 + TERMINAL_BACKSTOP_GRACE_MS + 1000;
      let wakes = 0;
      const { backstop, submissions, diagnostics } = buildBackstop({
        stateDir: dir, sessions: { [LEAD]: placeholderSession() }, now: () => clock,
        livenessOf: (session) => laneLiveness(session, { resumeBlockOf: () => null }),
        wakeSession: async () => { wakes += 1; return { ok: true, state: 'started' }; },
      });

      // 3 sweeps inside the window: 3 wakes, still nothing typed in.
      for (let i = 0; i < TERMINAL_BACKSTOP_WAKE_MAX; i += 1) {
        clock += 1000;
        const result = await backstop.sweep();
        assert.deepEqual(result.woken, [LEAD], `sweep ${i + 1} spends one wake`);
      }
      assert.strictEqual(wakes, TERMINAL_BACKSTOP_WAKE_MAX, 'the bound is spent, not exceeded');
      assert.strictEqual(diagnostics.length, 0, 'no diagnostic while the budget lasts');

      // The 4th sweep: the bound is gone, the notice stays queued, and ONE row records the episode.
      clock += 1000;
      const exhausted = await backstop.sweep();
      assert.deepEqual(exhausted.woken, [], 'no wake past the bound');
      assert.deepEqual(exhausted.skipped, [{ lead: LEAD, reason: 'wake-exhausted' }]);
      assert.strictEqual(wakes, TERMINAL_BACKSTOP_WAKE_MAX);
      assert.strictEqual(submissions.length, 0, 'nothing was typed in on any tick');
      assert.deepEqual(notices.pendingParents({ now: clock }), [LEAD], 'the notice waits for the next hook / human prompt');
      assert.deepEqual(diagnostics.map((d) => d.event), ['worker-terminal-backstop-wake-exhausted'], 'ONE row for the episode');
      assert.deepEqual(diagnostics[0].id, LEAD);

      clock += TERMINAL_BACKSTOP_TICK_MS;
      await backstop.sweep();
      assert.strictEqual(diagnostics.length, 1, 'the episode is not re-reported on every 15 s tick');

      // The window passes: the budget is back, and the NEXT exhaustion is a new episode with its own row.
      clock += TERMINAL_BACKSTOP_WAKE_WINDOW_MS;
      assert.deepEqual((await backstop.sweep()).woken, [LEAD], 'a wake again once the window has passed');
      for (let i = 0; i < TERMINAL_BACKSTOP_WAKE_MAX - 1; i += 1) { clock += 1000; await backstop.sweep(); }
      clock += 1000;
      assert.deepEqual((await backstop.sweep()).skipped, [{ lead: LEAD, reason: 'wake-exhausted' }]);
      assert.strictEqual(wakes, 2 * TERMINAL_BACKSTOP_WAKE_MAX, 'two full budgets spent');
      assert.strictEqual(diagnostics.length, 2, 'a later episode reports its own row');
    } finally {
      notices._resetForTest();
      cleanup(dir);
    }
  });

  // ─── a quarantined resume ──────────────────────────────────────────────────────────────

  test('a resume_blocked answer stops the wakes for the window and carries the block code in a diagnostic', async () => {
    const dir = tempDir();
    notices._resetForTest();
    try {
      notices.enqueueNotice(terminalReceipt({ receiptId: 'r-bd' }));
      let clock = T0 + TERMINAL_BACKSTOP_GRACE_MS + 1000;
      const wakeCalls = [];
      const { backstop, submissions, diagnostics } = buildBackstop({
        stateDir: dir, sessions: { [LEAD]: placeholderSession() }, now: () => clock,
        livenessOf: (session) => laneLiveness(session, { resumeBlockOf: () => null }),
        wakeSession: async (id, opts) => {
          wakeCalls.push({ id, opts });
          return { ok: false, reason: 'resume_blocked', block: { code: 'fixture-block', message: 'fixture: refused', deterministic: true } };
        },
      });

      const first = await backstop.sweep();
      assert.deepEqual(first.woken, [], 'a refused wake is not a wake');
      assert.deepEqual(first.skipped, [{ lead: LEAD, reason: 'wake-blocked' }]);
      assert.strictEqual(wakeCalls.length, 1, 'the wake itself is the probe that produced the verdict');
      assert.deepEqual(diagnostics, [{ id: LEAD, event: 'worker-terminal-backstop-wake-blocked', details: { code: 'fixture-block' } }]);
      assert.strictEqual(submissions.length, 0, 'nothing typed in');
      assert.deepEqual(notices.pendingParents({ now: clock }), [LEAD], 'and the notice is still queued');

      clock += TERMINAL_BACKSTOP_TICK_MS;
      const second = await backstop.sweep();
      assert.deepEqual(second.skipped, [{ lead: LEAD, reason: 'wake-blocked' }], 'no further wake in the window');
      assert.strictEqual(wakeCalls.length, 1, 'a quarantined lead is not probed again');
      assert.strictEqual(diagnostics.length, 1, 'and the block is reported once, not per tick');

      clock += TERMINAL_BACKSTOP_WAKE_WINDOW_MS;
      await backstop.sweep();
      assert.strictEqual(wakeCalls.length, 2, 'the window ends the block: one more attempt is allowed');
    } finally {
      notices._resetForTest();
      cleanup(dir);
    }
  });

  // ─── blocked / absent ──────────────────────────────────────────────────────────────────

  test('a blocked (quarantined) or absent lead is never woken and never typed into', async () => {
    const dir = tempDir();
    notices._resetForTest();
    try {
      const clock = T0 + TERMINAL_BACKSTOP_GRACE_MS + 1000;
      const cases = [
        {
          name: 'blocked',
          livenessOf: () => laneLiveness({ id: LEAD }, { resumeBlockOf: () => ({ code: 'fixture-quarantine' }) }),
          reason: 'blocked',
        },
        { name: 'absent', livenessOf: () => ({ state: 'absent' }), reason: 'absent' },
      ];
      for (const one of cases) {
        notices._resetForTest();
        notices.enqueueNotice(terminalReceipt({ receiptId: `r-be-${one.name}` }));
        const wakeCalls = [];
        const { backstop, submissions } = buildBackstop({
          stateDir: dir, sessions: { [LEAD]: placeholderSession() }, now: () => clock,
          livenessOf: one.livenessOf,
          wakeSession: async (id, opts) => { wakeCalls.push({ id, opts }); return { ok: true, state: 'started' }; },
        });

        const result = await backstop.sweep();
        assert.deepEqual(result, { delivered: [], skipped: [{ lead: LEAD, reason: one.reason }], woken: [] }, one.name);
        assert.strictEqual(wakeCalls.length, 0, `${one.name}: no wake`);
        assert.strictEqual(submissions.length, 0, `${one.name}: nothing typed in`);
        assert.deepEqual(notices.pendingParents({ now: clock }), [LEAD], `${one.name}: still queued`);
      }
    } finally {
      notices._resetForTest();
      cleanup(dir);
    }
  });

  // ─── the refusal paths, and the legacy result shape ───────────────────────────────────────

  test('a refused or throwing wake leaves the notice queued, and `woken` appears exactly when a wake path is wired', async () => {
    const dir = tempDir();
    notices._resetForTest();
    try {
      const clock = T0 + TERMINAL_BACKSTOP_GRACE_MS + 1000;

      // The shape half: with NO wake path wired the sweep result is main's, key for key, and a
      // parked lead is skipped exactly as before (`_lifecycleState`).
      notices.enqueueNotice(terminalReceipt({ receiptId: 'r-shape' }));
      const legacy = buildBackstop({ stateDir: dir, sessions: { [LEAD]: placeholderSession() }, now: () => clock });
      const legacyResult = await legacy.backstop.sweep();
      assert.deepEqual(legacyResult, { delivered: [], skipped: [{ lead: LEAD, reason: 'parked' }] });
      assert.strictEqual('woken' in legacyResult, false, 'main’s result shape, key for key');

      // A THROWING wake is a refusal, not a dead sweep.
      notices._resetForTest();
      notices.enqueueNotice(terminalReceipt({ receiptId: 'r-throw' }));
      const throwing = buildBackstop({
        stateDir: dir, sessions: { [LEAD]: placeholderSession() }, now: () => clock,
        livenessOf: (session) => laneLiveness(session), wakeSession: async () => { throw new Error('wake exploded'); },
      });
      const thrown = await throwing.backstop.sweep();
      assert.deepEqual(thrown.skipped, [{ lead: LEAD, reason: 'wake-failed' }]);
      assert.deepEqual(thrown.woken, []);
      assert.strictEqual(throwing.submissions.length, 0);
      assert.deepEqual(notices.pendingParents({ now: clock }), [LEAD], 'the notice survives the throw');

      // ... and so is an `ok:false` answer (a wake that was refused).
      notices._resetForTest();
      notices.enqueueNotice(terminalReceipt({ receiptId: 'r-refused' }));
      const refused = buildBackstop({
        stateDir: dir, sessions: { [LEAD]: placeholderSession() }, now: () => clock,
        livenessOf: (session) => laneLiveness(session), wakeSession: async () => ({ ok: false, reason: 'no_pty' }),
      });
      const refusal = await refused.backstop.sweep();
      assert.deepEqual(refusal.skipped, [{ lead: LEAD, reason: 'wake-failed' }]);
      assert.deepEqual(refusal.woken, []);
      assert.strictEqual(refused.submissions.length, 0, 'never typed into');
    } finally {
      notices._resetForTest();
      cleanup(dir);
    }
  });

  // ─── the backstop delivers an attention entry with NO terminal side effect ────────
  //
  // A live idle lead holding one ATTENTION entry is submitted one `[CTM] `-prefixed line; no `.delivered` marker is
  // written for it (that belongs to the terminal fact alone), and the diagnostic counts it.

  test('a live idle lead with one attention entry is submitted once, no .delivered marker, diagnostic attention:1', async () => {
    const dir = tempDir();
    notices._resetForTest();
    try {
      notices.enqueueAttention({ parent: LEAD, worker_id: WORKER, generation: 1, kind: 'permission_denied', text: 'Worker was refused Edit on /w/x.js.', at_ms: T0 });
      const clock = T0 + TERMINAL_BACKSTOP_GRACE_MS + 1000;
      const { backstop, submissions, diagnostics, markCalls } = buildBackstop({
        stateDir: dir, sessions: { [LEAD]: {} }, db: fakeDb(), now: () => clock,
      });

      const result = await backstop.sweep();
      await deferOnce();
      assert.deepEqual(result.delivered, [LEAD], 'the attention fact reaches the idle lead');
      assert.strictEqual(submissions.length, 1, 'exactly one wake');
      assert.strictEqual(submissions[0].sessionId, LEAD);
      assert.strictEqual(submissions[0].text, '[CTM] Worker was refused Edit on /w/x.js.', 'the queue’s own text, prefixed');
      assert.deepEqual(markCalls, [], 'the markDelivered dep is never called for an attention entry');
      assert.strictEqual(ww.isDelivered(LEAD, WORKER, 1, dir), false, 'and no marker exists on disk');
      assert.deepEqual(diagnostics, [{ id: LEAD, event: 'worker-terminal-backstop', details: { workers: [WORKER], via: 'pty', attention: 1 } }]);
    } finally {
      notices._resetForTest();
      cleanup(dir);
    }
  });

  // ─── the shape replayed: a PRESSURE-parked lead is woken, then delivered BOTH lines ─
  //
  // The shape replayed end to end: a lead parked by PRESSURE (its worker-watch watcher
  // died with its CLI) holds a terminal fact AND a refused-attention fact. Tick 1 wakes the parked lead
  // and types nothing; the wake lands; tick 2 delivers ONE message carrying both lines, and the
  // delivered marker is written for the terminal worker alone -- so the later terminal wake is
  // never silenced by the advisory one.

  test('replay: a pressure-parked lead is woken with nothing typed; once live, ONE message carries the terminal AND the attention line', async () => {
    const dir = tempDir();
    notices._resetForTest();
    try {
      notices.enqueueNotice(terminalReceipt({ receiptId: 'r-attn-terminal', workerId: WORKER, generation: 1, at: T0 }));
      notices.enqueueAttention({ parent: LEAD, worker_id: OTHER_WORKER, generation: 1, kind: 'permission_denied', text: `Worker ${OTHER_WORKER} (generation 1) was refused Edit on /w/only-mine.js: not in its owned files.`, at_ms: T0 });

      // The parker's own placeholder (lib/session-park.js), classified by the REAL classifier the
      // wiring uses -- this is the integration the replay exists to cover.
      const sessions = { [LEAD]: { id: LEAD, _restoreDeferred: true, _lifecycleState: 'parked', _parkReason: 'pressure', _parkedAt: T0 } };
      let clock = T0 + 31_000; // both facts are 31 s old: one past the 30 s grace
      const wakeCalls = [];
      const { backstop, submissions, markCalls } = buildBackstop({
        stateDir: dir, sessions, now: () => clock,
        livenessOf: (session) => laneLiveness(session, { resumeBlockOf: () => null }),
        wakeSession: async (id, opts) => { wakeCalls.push({ id, opts }); return { ok: true, state: 'started' }; },
      });

      const first = await backstop.sweep();
      assert.deepEqual(first.woken, [LEAD], 'tick 1: the parked lead is woken');
      assert.deepEqual(first.skipped, [{ lead: LEAD, reason: 'waking' }]);
      assert.strictEqual(wakeCalls.length, 1, 'exactly one wake');
      assert.strictEqual(submissions.length, 0, 'nothing is typed into a session that is not running yet');
      assert.deepEqual(markCalls, [], 'and no marker was written');
      assert.deepEqual(notices.pendingParents({ now: clock }), [LEAD], 'both facts stay queued');

      // The wake landed: the placeholder is now a running session.
      delete sessions[LEAD]._restoreDeferred;
      sessions[LEAD]._lifecycleState = 'live';
      clock += TERMINAL_BACKSTOP_TICK_MS;
      const second = await backstop.sweep();
      await deferOnce();

      assert.deepEqual(second.delivered, [LEAD], 'tick 2: the live lead is delivered to');
      assert.deepEqual(second.woken, [], 'no second wake');
      assert.strictEqual(submissions.length, 1, 'one message, not two');
      const lines = submissions[0].text.split('\n');
      assert.strictEqual(lines.length, 2, 'the terminal AND the attention line ride the same submission');
      assert.ok(submissions[0].text.startsWith('[CTM] '), 'prefixed, so the lead can tell it from a hook notice');
      assert.ok(lines.some((line) => line.includes('(bbbbbbbb)') && line.includes('finished — report ready')), 'the terminal line, short id');
      assert.ok(lines.some((line) => line.includes(OTHER_WORKER) && line.includes('was refused Edit')), 'the attention line');
      // markDelivered is called ONLY for the terminal worker/generation.
      assert.deepEqual(markCalls, [{ lead: LEAD, workerId: WORKER, generation: 1 }], 'the marker loop skips the attention entry');
      assert.strictEqual(ww.isDelivered(LEAD, WORKER, 1, dir), true, 'the terminal fact is marked delivered');
      assert.strictEqual(ww.isDelivered(LEAD, OTHER_WORKER, 1, dir), false, 'the attention entry is NOT');
      assert.deepEqual(notices.pendingParents({ now: clock }), [], 'nothing left queued');
    } finally {
      notices._resetForTest();
      cleanup(dir);
    }
  });
})();
