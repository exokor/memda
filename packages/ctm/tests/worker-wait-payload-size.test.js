'use strict';

// The two wait-answer cuts.
//
//   * a NON-terminal wake answers with the wake fact and the worker summary alone (<= 1,000
//     chars serialized with 6 workers), and `?verbose=1` returns today's full payload.
//   * a terminal read hands `report_text` over ONCE per worker generation; a later wait or
//     status for the same generation answers with report_path + report_sha256 +
//     report_already_returned:true and no text (again, `?verbose=1` opts out).
//
// Tier: unit. Both handlers are driven DIRECTLY with fake req/res against a hand-built dep bag
// (requiring lib/api-router would classify this file integration, tools/tier-placement-lint.js). A
// temp data dir holds the report file and the watch state; nothing touches a live CTM, a port, or
// the network, and the waiter is a stub that answers 'timeout' at once, so no test ever sleeps
// (a bounded stub, no wall-clock wait).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const sessionsApi = require('../lib/api/sessions');
const { handleWorkerStatus, handleWorkersWait } = require('../lib/api/sessions/parts/01-functions');
const obs = require('../lib/session-create/worker-observability');
const waitPayload = require('../lib/session-create/wait-payload');
// The hook's own channel is the marker this module writes and the reads read.
const ww = require('../lib/session-create/worker-watch');

const RUNTIME_TOKEN = 'wait-payload-token-' + 's'.repeat(24);
const LEAD_RAW = 'lead-thread';
const LEAD = 'lead-live';
const WORKER = crypto.randomUUID();
// Six live workers: the widest set the character budget covers.
const SIX = Array.from({ length: 6 }, () => crypto.randomUUID());

const REPORT_TEXT = [
  '# Worker report',
  '',
  'Fixed at `src/alpha.js:12` and src/beta.ts:340.',
  'See (lib/gamma.mjs:7) too.',
].join('\n');

const STATE = { dir: null, rows: [], statusFor: () => ({ status: 'working', generation: 1 }) };

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function reportPathFor(id) {
  return path.join(STATE.dir, 'worker-reports', `${id}.md`);
}

function writeReportFile(id, text) {
  fs.mkdirSync(path.join(STATE.dir, 'worker-reports'), { recursive: true });
  fs.writeFileSync(reportPathFor(id), text);
}

function workerRow(id, over = {}) {
  return {
    ctm_session_id: id,
    parent_ctm_session_id: LEAD,
    generation: 1,
    agent: 'claude',
    terminal_status: '',
    terminal_at: '',
    consumed_at: '',
    acknowledged_at: '',
    hide_at: '',
    report_path: reportPathFor(id),
    runtime_json: JSON.stringify({ generation: 1 }),
    ...over,
  };
}

// A status payload with every heavy key the non-terminal answer used to carry, so a slim answer
// is provably not carrying them.
function heavyStatus(over = {}) {
  return {
    status: 'working',
    generation: 1,
    report_path: reportPathFor(WORKER),
    report_present: false,
    report_source: null,
    report_text: '',
    report_citation_rows: null,
    report_chars: null,
    report_provisional: false,
    last_message_path: '',
    turns: 12,
    exitCode: null,
    request_budget: { requestCount: 29, knownOutputTokens: 48000 },
    progress: { state: 'working', note: 'x'.repeat(200) },
    advisories: ['an advisory'],
    event_receipts: [{ receipt_id: 'r-1', state: 'terminal', evidence: 'y'.repeat(400) }],
    tool_counts: { Read: 23, Bash: 8 },
    owned_paths: ['/tmp/ctm-fixture/**'],
    failure: null,
    ...over,
  };
}

function timingOutHandle() {
  return {
    promise: Promise.resolve({ why: 'timeout', workerId: null, detail: null, decisions: [] }),
    release() {},
    setGeneration() {},
  };
}

function advisoryHandle() {
  return {
    promise: Promise.resolve({
      why: 'advisory', workerId: WORKER, detail: { reason: 'needs the lead' },
      decisions: [{ worker_id: WORKER, decision: 'WAKE_LEAD', silent: false }],
    }),
    release() {},
    setGeneration() {},
  };
}

const realWaitForWorkers = obs.waitForWorkers;

test.before(() => {
  STATE.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp2-wait-payload-'));
  STATE.savedToken = process.env.CTM_TOKEN;
  STATE.savedDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_TOKEN = RUNTIME_TOKEN;
  process.env.CTM_DATA_DIR = STATE.dir;
  sessionsApi.configure({
    sendJsonResponse: (res, statusCode, payload) => { res.statusCode = statusCode; res.body = payload; },
    readJsonRequestBody: async () => ({}),
    fs,
    // A lead that is not in memory and has no agent_sessions row: the harness cannot be read, so
    // the wake decision is a plain 'wait' with no hook probe and no installer read.
    getSession: () => null,
    delegateWorker: {
      getWorkerStatus: (id) => STATE.statusFor(id),
      resolveParentCtmSessionId: () => ({ parent_ctm_session_id: LEAD, parent_resolution: 'live' }),
      markAcknowledged: () => {},
      markConsumed: () => {},
      markAgentConsumed: () => {},
    },
    oauthProxySupervisor: {},
    dbModule: {
      getWorkerSession: (id) => STATE.rows.find((row) => row.ctm_session_id === id) || null,
      getAgentSessionByCtmId: () => null,
      listWorkerSessionsByParent: (parent) => STATE.rows.filter((row) => row.parent_ctm_session_id === parent),
      updateWorkerSession: (id, patch = {}) => {
        const row = STATE.rows.find((item) => item.ctm_session_id === id);
        if (!row) return false;
        Object.assign(row, patch);
        return true;
      },
    },
  });
});

test.after(() => {
  obs.waitForWorkers = realWaitForWorkers;
  if (STATE.savedToken === undefined) delete process.env.CTM_TOKEN; else process.env.CTM_TOKEN = STATE.savedToken;
  if (STATE.savedDataDir === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = STATE.savedDataDir;
  fs.rmSync(STATE.dir, { recursive: true, force: true });
});

// The shared `.delivered` marker is a FILE under the per-run data dir
// (`<dataDir>/worker-watch/<lead>/<worker>.delivered`), so it outlives one test in a file that
// reuses the same WORKER id. Every case below starts from "this lead has not been handed this
// worker's fact yet" -- which is what its own assertions describe -- so the directory is dropped
// between cases. The in-memory dedup map is reset by each case explicitly, exactly as before.
test.beforeEach(() => {
  fs.rmSync(path.join(STATE.dir, 'worker-watch'), { recursive: true, force: true });
});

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

async function driveWholeSet(query) {
  const { req, res, url } = fakeReqRes(`/api/sessions/workers/wait?${query}`);
  await handleWorkersWait(req, res, url);
  assert.equal(res.statusCode, 200, `whole-set wait answered ${res.statusCode}: ${JSON.stringify(res.body)}`);
  return res.body;
}

async function driveSingle(query) {
  const { req, res, url } = fakeReqRes(`/api/sessions/${WORKER}/worker-status?${query}`);
  await handleWorkerStatus(req, res, WORKER, url);
  assert.equal(res.statusCode, 200, `single wait answered ${res.statusCode}: ${JSON.stringify(res.body)}`);
  return res.body;
}

const WHOLE_SET = `lead_agent_session_id=${LEAD_RAW}&wait_ms=1000&watch=off`;

// ── the non-terminal wake ─────────────────────────────────────────────────────────────────────

test('a non-terminal whole-set wake with 6 workers is <= 1000 chars, and ?verbose=1 returns the full payload', async () => {
  waitPayload._resetForTest();
  STATE.rows = SIX.map((id) => workerRow(id));
  STATE.statusFor = () => heavyStatus({ status: 'working' });
  obs.waitForWorkers = timingOutHandle;

  const slim = await driveWholeSet(WHOLE_SET);
  const serialized = JSON.stringify(slim);
  assert.equal(slim.woke_on, 'timeout');
  assert.ok(serialized.length <= 1000, `the slim payload is ${serialized.length} chars: ${serialized}`);
  assert.equal(slim.workers.length, 6);
  assert.deepEqual(Object.keys(slim).sort(), ['lead_next_step', 'lead_wake_branch', 'woke_on', 'workers'].sort(),
    'only the wake fact, the summary and the next step survive');
  for (const row of slim.workers) {
    assert.deepEqual(Object.keys(row).sort(), ['ctm_session_id', 'status', 'terminal'], JSON.stringify(row));
  }
  // The heavy keys the non-terminal answer used to carry are gone, and every worker is still named.
  for (const gone of ['worker', 'waited_ms', 'watcher_reason', 'watcher_decisions', 'event_receipts', 'request_budget']) {
    assert.equal(gone in slim, false, `the slim payload must not carry ${gone}`);
  }
  assert.deepEqual(slim.workers.map((row) => row.ctm_session_id), SIX);
  assert.ok(typeof slim.lead_next_step === 'string' && slim.lead_next_step.includes(SIX[0]), 'the live worker is still named');

  const verbose = await driveWholeSet(`${WHOLE_SET}&verbose=1`);
  assert.equal(verbose.woke_on, 'timeout');
  assert.ok(JSON.stringify(verbose).length > serialized.length, 'verbose is the full payload');
  assert.equal(verbose.waited_ms >= 0, true);
  assert.deepEqual(verbose.watcher_decisions, []);
  assert.equal('event_receipts' in verbose, false, 'the whole-set answer never carried a nested status payload of its own');
});

test('an advisory wake drops the woken worker\'s full status payload; ?verbose=1 keeps it', async () => {
  waitPayload._resetForTest();
  STATE.rows = [workerRow(WORKER)];
  STATE.statusFor = () => heavyStatus({ status: 'working', generation: 1 });
  obs.waitForWorkers = advisoryHandle;

  const slim = await driveWholeSet(WHOLE_SET);
  assert.equal(slim.woke_on, 'advisory');
  assert.equal('worker' in slim, false, 'the woken worker\'s status payload is not what a lead about to wait again reads');
  assert.ok(slim.lead_next_step.startsWith(`Worker ${WORKER} is still working.`), slim.lead_next_step);
  assert.ok(JSON.stringify(slim).length <= 1000, JSON.stringify(slim).length);

  const verbose = await driveWholeSet(`${WHOLE_SET}&verbose=1`);
  assert.equal(verbose.woke_on, 'advisory');
  assert.equal(verbose.worker.status, 'working', 'verbose keeps the nested payload');
  assert.equal(verbose.worker.event_receipts.length, 1);
  assert.equal(verbose.worker.request_budget.requestCount, 29);
  assert.ok(JSON.stringify(verbose).length > 1000, `the full payload is the fat one: ${JSON.stringify(verbose).length}`);
  assert.equal(verbose.watcher_decisions.length, 1);
});

test('the single-worker wait is slim on a non-terminal wake too, and ?verbose=1 keeps the status body', async () => {
  waitPayload._resetForTest();
  STATE.rows = [workerRow(WORKER)];
  STATE.statusFor = () => heavyStatus({ status: 'working', generation: 1 });
  obs.waitForWorkers = timingOutHandle;

  const slim = await driveSingle(`wait_ms=1000&lead_agent_session_id=${LEAD_RAW}&watch=off`);
  assert.equal(slim.woke_on, 'timeout');
  assert.equal(slim.status, 'working', 'the worker status a lead is waiting on is still named');
  assert.equal(slim.ctm_session_id, WORKER);
  assert.equal(slim.generation, 1);
  assert.equal(typeof slim.lead_next_step, 'string');
  for (const gone of ['event_receipts', 'request_budget', 'progress', 'tool_counts', 'owned_paths', 'advisories']) {
    assert.equal(gone in slim, false, `the slim single-worker answer must not carry ${gone}`);
  }
  assert.ok(JSON.stringify(slim).length <= 1000, JSON.stringify(slim).length);

  const verbose = await driveSingle(`wait_ms=1000&lead_agent_session_id=${LEAD_RAW}&watch=off&verbose=1`);
  assert.equal(verbose.status, 'working');
  assert.equal(verbose.event_receipts.length, 1);
  assert.equal(verbose.request_budget.requestCount, 29);
  assert.ok(JSON.stringify(verbose).length > 1000, JSON.stringify(verbose).length);
});

test('a terminal wait is NEVER slimmed (the wake carries mail)', async () => {
  waitPayload._resetForTest();
  writeReportFile(WORKER, REPORT_TEXT);
  STATE.rows = [workerRow(WORKER, { terminal_status: 'report_ready', terminal_at: '2026-11-16T00:00:00.000Z' })];
  STATE.statusFor = () => ({
    status: 'report_ready', generation: 1, report_path: reportPathFor(WORKER), report_present: true,
    report_source: 'report', report_provisional: false, event_receipts: [{ receipt_id: 'r-1' }],
  });
  obs.waitForWorkers = timingOutHandle;

  const body = await driveSingle(`wait_ms=1000&lead_agent_session_id=${LEAD_RAW}&watch=off&include_report=1`);
  assert.equal(body.woke_on, 'terminal');
  assert.equal(body.report_text, REPORT_TEXT, 'a terminal wake keeps the text');
  assert.equal(body.event_receipts.length, 1, 'and the rest of the status body');
  assert.equal(body.report_already_returned, false, 'this read IS the delivery');
});

// ── the terminal read ─────────────────────────────────────────────────────────────────────────

test('the second terminal read of a generation carries no report_text, but names the path, the digest and the fact', async () => {
  waitPayload._resetForTest();
  writeReportFile(WORKER, REPORT_TEXT);
  STATE.rows = [workerRow(WORKER, { terminal_status: 'report_ready', terminal_at: '2026-11-16T00:00:00.000Z' })];
  STATE.statusFor = () => ({
    status: 'report_ready', generation: 1, report_path: reportPathFor(WORKER), report_present: true,
    report_source: 'report', report_provisional: false, report_citation_rows: 3, report_chars: REPORT_TEXT.length,
  });
  obs.waitForWorkers = timingOutHandle;

  const first = await driveSingle(`wait_ms=1000&lead_agent_session_id=${LEAD_RAW}&watch=off&include_report=1`);
  assert.equal(first.report_text, REPORT_TEXT);
  assert.equal(first.report_already_returned, false);
  assert.equal(first.report_sha256, sha256(REPORT_TEXT), 'the digest of the text this read handed over');

  const second = await driveSingle(`wait_ms=1000&lead_agent_session_id=${LEAD_RAW}&watch=off&include_report=1`);
  assert.equal('report_text' in second, false, 'the text goes over once per generation');
  assert.equal('report_text_truncated' in second, false);
  assert.equal(second.report_already_returned, true);
  assert.equal(second.report_sha256, sha256(REPORT_TEXT));
  assert.equal(second.report_path, reportPathFor(WORKER), 'the location is still named');
  assert.equal(second.report_citation_rows, 3, 'the small counts are untouched');

  // The status route (no wait_ms) dedups against the same fact: a later STATS read is a later read.
  const status = await driveSingle('include_report=1');
  assert.equal('report_text' in status, false);
  assert.equal(status.report_already_returned, true);

  // ?verbose=1 is the opt-out: the text comes back and the payload is left exactly as the
  // reader built it (no report_already_returned / report_sha256 key added).
  const verbose = await driveSingle(`wait_ms=1000&lead_agent_session_id=${LEAD_RAW}&watch=off&include_report=1&verbose=1`);
  assert.equal(verbose.report_text, REPORT_TEXT);
  assert.equal('report_already_returned' in verbose, false);
  assert.equal('report_sha256' in verbose, false);
});

test('a resumed worker (generation 2) is delivered once more', async () => {
  waitPayload._resetForTest();
  writeReportFile(WORKER, REPORT_TEXT);
  STATE.rows = [workerRow(WORKER, { terminal_status: 'report_ready', terminal_at: '2026-11-16T00:00:00.000Z' })];
  STATE.statusFor = () => ({
    status: 'report_ready', generation: STATE.rows[0].generation, report_path: reportPathFor(WORKER),
    report_present: true, report_source: 'report', report_provisional: false,
  });
  obs.waitForWorkers = timingOutHandle;

  const first = await driveSingle(`wait_ms=1000&lead_agent_session_id=${LEAD_RAW}&watch=off&include_report=1`);
  assert.equal(first.report_text, REPORT_TEXT);
  const again = await driveSingle(`wait_ms=1000&lead_agent_session_id=${LEAD_RAW}&watch=off&include_report=1`);
  assert.equal('report_text' in again, false);

  // A resume is a new generation: the report is handed over again (the delivery fact is per generation).
  STATE.rows[0].generation = 2;
  const resumed = await driveSingle(`wait_ms=1000&lead_agent_session_id=${LEAD_RAW}&watch=off&include_report=1`);
  assert.equal(resumed.generation, 2);
  assert.equal(resumed.report_text, REPORT_TEXT, 'generation 2 has not been delivered yet');
  assert.equal(resumed.report_already_returned, false);
});

test('a provisional report is not a delivery -- the real report still arrives', async () => {
  waitPayload._resetForTest();
  writeReportFile(WORKER, REPORT_TEXT);
  STATE.rows = [workerRow(WORKER, { terminal_status: '', terminal_at: '' })];
  STATE.statusFor = () => ({
    status: 'report_ready', generation: 1, report_path: reportPathFor(WORKER), report_present: true,
    report_source: 'report', report_provisional: true, exitCode: null,
  });

  // The plain status read (no wait_ms), so the payload under test is the reader's own: a provisional
  // report_ready is a live worker's interim text, not its report, so it records no delivery.
  const provisional = await driveSingle('include_report=1');
  assert.equal(provisional.report_text, REPORT_TEXT, 'the interim text is still served');
  assert.equal('report_already_returned' in provisional, false, 'a provisional report is not a delivery and records nothing');

  // The worker's real exit (no longer provisional): the report is a delivery now, so the NEXT read
  // declines to repeat it.
  STATE.statusFor = () => ({
    status: 'report_ready', generation: 1, report_path: reportPathFor(WORKER), report_present: true,
    report_source: 'report', report_provisional: false,
  });
  const terminal = await driveSingle('include_report=1');
  assert.equal(terminal.report_text, REPORT_TEXT);
  assert.equal(terminal.report_already_returned, false);
  const after = await driveSingle('include_report=1');
  assert.equal('report_text' in after, false);
  assert.equal(after.report_already_returned, true);
});

// The OTHER delivery channel is the worker-watch hook, which tells the lead "Worker X
// report_ready: report <path>" and writes its own `.delivered` marker -- no read of this process ever
// ran, so the in-memory map above knows nothing about it and the hook's own fact was handed over
// again (the same 10,182-char report re-sent to a lead the hook
// had already woken). The caller that wrote the marker is the only place that can answer "was this
// delivered BEFORE this read?" -- it writes the marker before this runs -- so it states the fact.
test('a fact the worker-watch hook already delivered is not handed over a second time', () => {
  waitPayload._resetForTest();
  const hooked = { status: 'report_ready', generation: 1, report_path: '/tmp/r.md', report_text: 'the report' };
  waitPayload.applyTerminalReportDedup(hooked, { url: null, workerId: 'w-hook', deliveredByWatch: true });
  assert.equal('report_text' in hooked, false, 'the lead already has this fact: the text is withheld');
  assert.equal(hooked.report_already_returned, true);
  assert.equal(hooked.report_sha256, sha256('the report'), 'the digest of the text being withheld is still named');
  assert.equal(hooked.report_path, '/tmp/r.md', 'and the location');
  // The map records it too, so the NEXT read of the same generation is answered the same way.
  assert.equal(waitPayload.reportAlreadyReturned('w-hook', 1), true);

  // A hook-delivered fact on a read that carries NO text is untouched by the flag: the caller can
  // still ask for the text later (only a text read is a delivery, exactly as without the flag).
  const noText = { status: 'exited', generation: 1, report_path: '/tmp/r.md' };
  waitPayload.applyTerminalReportDedup(noText, { url: null, workerId: 'w-hook2', deliveredByWatch: true });
  assert.equal('report_already_returned' in noText, false);
  assert.equal(waitPayload.reportAlreadyReturned('w-hook2', 1), false);
  const later = { status: 'exited', generation: 1, report_path: '/tmp/r.md', report_text: 'the report' };
  waitPayload.applyTerminalReportDedup(later, { url: null, workerId: 'w-hook2', deliveredByWatch: true });
  assert.equal('report_text' in later, false, 'the next text read still declines the second hand-over');
  assert.equal(waitPayload.reportAlreadyReturned('w-hook2', 2), false, 'a resume is still a new fact');

  // ?verbose=1 stays the explicit opt-out, and no flag at all keeps today's behaviour.
  const verbose = { status: 'report_ready', generation: 1, report_text: 'x' };
  waitPayload.applyTerminalReportDedup(verbose, { url: new URL('http://x/?verbose=1'), workerId: 'w-hook3', deliveredByWatch: true });
  assert.equal(verbose.report_text, 'x');
  waitPayload._resetForTest();
  const plain = { status: 'report_ready', generation: 1, report_text: 'x' };
  waitPayload.applyTerminalReportDedup(plain, { url: null, workerId: 'w-hook4' });
  assert.equal(plain.report_text, 'x', 'without the flag this read IS the delivery');
  assert.equal(plain.report_already_returned, false);
});

// The module itself: the map is keyed by worker AND generation (a resume is a new fact) and a
// non-include read delivers nothing, so it records nothing.
test('reportAlreadyReturned is per worker generation and only a text read records one', () => {
  waitPayload._resetForTest();
  assert.equal(waitPayload.reportAlreadyReturned('w-1', 1), false);
  assert.equal(waitPayload.returnedKey('w-1', 2), 'w-1:2');
  // A payload that carries no text records nothing.
  const plain = { status: 'report_ready', generation: 1, report_path: '/tmp/r.md' };
  assert.equal(waitPayload.applyTerminalReportDedup(plain, { workerId: 'w-1', url: null }), plain);
  assert.equal('report_already_returned' in plain, false);
  assert.equal(waitPayload.reportAlreadyReturned('w-1', 1), false);
  // ...and the read that carries the text does.
  const withText = { status: 'report_ready', generation: 1, report_path: '/tmp/r.md', report_text: 'hello' };
  waitPayload.applyTerminalReportDedup(withText, { workerId: 'w-1', url: null });
  assert.equal(withText.report_already_returned, false);
  assert.equal(waitPayload.reportAlreadyReturned('w-1', 1), true);
  assert.equal(waitPayload.reportAlreadyReturned('w-1', 2), false, 'a resume is a new fact');
  assert.equal(waitPayload.verboseRequested(new URL('http://x/?verbose=1')), true);
  assert.equal(waitPayload.verboseRequested(new URL('http://x/?verbose=0')), false);
  assert.equal(waitPayload.verboseRequested(null), false);
});

// ── the worker-watch hook's delivery ──────────────────────────────────────────────────────────
//
// The two cuts above dedup against CTM's OWN record of a delivery (the in-memory map, and the
// delivery stamp on the row). The worker-watch HOOK is a separate process: it prints "Worker <id> <status>:
// report <path>" and writes the shared `.delivered` marker, and no read in this process ever ran, so
// neither record knows about it. The wait then woke the lead on a fact it already had and handed the
// whole report over again (live,: the same 10,182-char report re-sent to a lead
// the hook had already woken). The fact reaches a lead ONCE per generation, whichever path
// delivered it first -- so the marker is read as a delivery by the wait's selection AND by the read
// that follows, and the read names the location and the digest instead of the text.

// `markDeliveredByRead` is the same writer the watcher's own wake uses (worker-watch.js), so a test
// can stand in for the hook by writing exactly what the hook writes.
function hookDelivered(workerId, generation = 1) {
  return ww.markDeliveredByRead(STATE.dir, LEAD, workerId, generation, Date.now());
}

test('a whole-set wait does not select a terminal worker the hook already delivered', async () => {
  waitPayload._resetForTest();
  const hooked = WORKER;
  const waiting = SIX[0];
  writeReportFile(hooked, REPORT_TEXT);
  writeReportFile(waiting, REPORT_TEXT);
  STATE.rows = [
    // The hooked worker terminalized FIRST, so a wait that ignored the marker would answer with it.
    workerRow(hooked, { terminal_status: 'report_ready', terminal_at: '2026-11-16T00:00:00.000Z' }),
    workerRow(waiting, { terminal_status: 'report_ready', terminal_at: '2026-11-16T00:01:00.000Z' }),
  ];
  STATE.statusFor = (id) => ({
    status: 'report_ready', generation: 1, report_path: reportPathFor(id), report_present: true,
    report_source: 'report', report_provisional: false, report_citation_rows: 3, report_chars: REPORT_TEXT.length,
  });
  obs.waitForWorkers = timingOutHandle;
  assert.equal(await hookDelivered(hooked), true, 'the hook wrote its marker for this worker');

  const set = await driveWholeSet(WHOLE_SET);
  assert.equal(set.woke_on, 'terminal');
  assert.equal(set.worker.ctm_session_id, waiting, 'the undelivered worker is the one that answers');
  assert.equal(set.workers.length, 2, 'and both are still named in the summary');

  // The same world with the marker removed: the hooked worker is selected again -- the marker, not
  // anything about the row, is what suppressed it.
  fs.rmSync(path.join(STATE.dir, 'worker-watch'), { recursive: true, force: true });
  const withoutMarker = await driveWholeSet(WHOLE_SET);
  assert.equal(withoutMarker.woke_on, 'terminal');
  assert.equal(withoutMarker.worker.ctm_session_id, hooked, 'earliest terminal first, as before');
});

test('a single-id wait answers its worker\'s terminal fact at once, and withholds text the hook already delivered', async () => {
  waitPayload._resetForTest();
  writeReportFile(WORKER, REPORT_TEXT);
  STATE.rows = [workerRow(WORKER, { terminal_status: 'report_ready', terminal_at: '2026-11-16T00:00:00.000Z' })];
  STATE.statusFor = () => ({
    status: 'report_ready', generation: 1, report_path: reportPathFor(WORKER), report_present: true,
    report_source: 'report', report_provisional: false, report_citation_rows: 3, report_chars: REPORT_TEXT.length,
  });
  // A lead that NAMES a worker wants that worker's state now -- the hook's
  // own delivery is a different channel's business and must not make this wait park. The fact is
  // terminal, so the answer is the full terminal payload; the ONE thing the hook's delivery changes
  // is the text, which is not sent a second time (the read names the path and the digest instead).
  // The stub handle answers 'timeout' at once, so a park would be observable and cheap either way.
  obs.waitForWorkers = timingOutHandle;
  assert.equal(await hookDelivered(WORKER), true, 'the hook wrote its marker for this worker');

  const answered = await driveSingle(`wait_ms=1000&lead_agent_session_id=${LEAD_RAW}&watch=off&include_report=1`);
  assert.equal(answered.woke_on, 'terminal', 'the named worker is answered at once, marker or no marker');
  assert.equal(answered.status, 'report_ready', 'the final status is reported as itself');
  assert.equal(answered.failure, undefined, 'a clean finisher is never a failure');
  assert.equal('report_text' in answered, false, 'the hook already handed this lead the fact: no text a second time');
  assert.equal(answered.report_already_returned, true);
  assert.equal(answered.report_sha256, sha256(REPORT_TEXT), 'the digest of the withheld text is still named');
  assert.equal(answered.report_path, reportPathFor(WORKER), 'and the location');

  // The same world with the marker removed: the read is the FIRST delivery, so it carries the text.
  fs.rmSync(path.join(STATE.dir, 'worker-watch'), { recursive: true, force: true });
  waitPayload._resetForTest();
  const firstDelivery = await driveSingle(`wait_ms=1000&lead_agent_session_id=${LEAD_RAW}&watch=off&include_report=1`);
  assert.equal(firstDelivery.woke_on, 'terminal');
  assert.equal(firstDelivery.report_already_returned, false, 'no other channel delivered it, so this read does');
  assert.equal(firstDelivery.report_text, REPORT_TEXT);
});

test('a read of a fact the hook already delivered names the path and the digest, never the text', async () => {
  waitPayload._resetForTest();
  const fresh = SIX[1];
  writeReportFile(WORKER, REPORT_TEXT);
  writeReportFile(fresh, REPORT_TEXT);
  STATE.rows = [workerRow(WORKER, { terminal_status: 'report_ready', terminal_at: '2026-11-16T00:00:00.000Z' })];
  STATE.statusFor = (id) => ({
    status: 'report_ready', generation: 1, report_path: reportPathFor(id), report_present: true,
    report_source: 'report', report_provisional: false, report_citation_rows: 3, report_chars: REPORT_TEXT.length,
  });
  assert.equal(await hookDelivered(WORKER), true);

  // The read must NAME the owning lead: a callerless read proves no ownership, so it records nothing
  // and is answered exactly as before (the marker is per (lead, worker, generation)).
  const read = await driveSingle(`include_report=1&lead_agent_session_id=${LEAD_RAW}`);
  assert.equal('report_text' in read, false, 'the hook already handed this lead the fact: the text is not sent again');
  assert.equal('report_text_truncated' in read, false);
  assert.equal(read.report_already_returned, true);
  assert.equal(read.report_sha256, sha256(REPORT_TEXT), 'the digest of the withheld text is still named');
  assert.equal(read.report_path, reportPathFor(WORKER), 'and the location');
  assert.equal(read.report_previously_delivered, false,
    'CTM\'s own delivery stamp is about READS, and no read delivered this one -- the two keys are different facts');

  // A worker the hook did NOT deliver is unaffected: the flag is the marker, not a blanket refusal.
  STATE.rows.push(workerRow(fresh, { terminal_status: 'report_ready', terminal_at: '2026-11-16T00:02:00.000Z' }));
  const { req, res, url } = fakeReqRes(`/api/sessions/${fresh}/worker-status?include_report=1`);
  await handleWorkerStatus(req, res, fresh, url);
  assert.equal(res.body.report_text, REPORT_TEXT, 'an undelivered worker still hands its report over');
  assert.equal(res.body.report_already_returned, false);

  // The next generation is a NEW fact: the resume's report is delivered even though the marker sits
  // at generation 1 (deliveredCovers is `markerGeneration >= generation`).
  STATE.rows[0].generation = 2;
  STATE.statusFor = (id) => ({
    status: 'report_ready', generation: 2, report_path: reportPathFor(id), report_present: true,
    report_source: 'report', report_provisional: false,
  });
  const resumed = await driveSingle(`wait_ms=1000&lead_agent_session_id=${LEAD_RAW}&watch=off&include_report=1`);
  assert.equal(resumed.generation, 2);
  assert.equal(resumed.report_text, REPORT_TEXT, 'generation 2 has not been delivered yet');
  assert.equal(resumed.report_already_returned, false);
});
