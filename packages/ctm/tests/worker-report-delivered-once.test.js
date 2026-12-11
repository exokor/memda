'use strict';

// A worker report is handed to its lead ONCE.
//
// The bug: the durable delivery stamp (runtime_json.report_delivered_generation) was written only for
// a FINAL status, yet a provisional report_ready read already hands its text to the lead (Memda's
// lead view emits report_text iff report_previously_delivered is false). The later terminal read then
// sent the same text a second time -- repeated copies of one report over a long run.
//
//   - a provisional report_ready read returns the text and stamps generation + sha256
//   - the next read (terminal, identical text) answers report_previously_delivered:true
//   - the next read with DIFFERENT final text answers false and re-stamps
//   - a legacy row (generation stamp, no sha) keeps today's answer
//   - CTM_WORKER_WAIT_REAP_ONCE=0 keeps today's behaviour for the WHOLE rule
//   - the whole-set wait does not re-select a worker whose identical report was handed over
//   - meta: 10 alternating status/wait reads deliver the report text exactly once
//
// Tier: unit -- both handlers are driven DIRECTLY with fake req/res against a hand-built dep bag
// (requiring lib/api-router would classify this file integration, tools/tier-placement-lint.js). The
// report file lives in a per-file tmp data dir, and the waiter is a stub that answers 'timeout' at
// once, so no test sleeps. Invented ids only.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The switchboard the part reads (S.workerObservability, S.isTerminalWorkerRow, S.resolveRuntimeGoalToken,
// ...) is populated by lib/api/sessions.js's own loader; requiring it binds nothing and starts no server.
require('../lib/api/sessions');
const functions1 = require('../lib/api/sessions/parts/01-functions');
const obs = require('../lib/session-create/worker-observability');
const waitPayload = require('../lib/session-create/wait-payload');
// The hook's channel is the marker this module writes -- its own format, its own
// file, written by a process no read here ever ran in.
const ww = require('../lib/session-create/worker-watch');
const { getDataDir } = require('../lib/data-dir');

const RUNTIME_TOKEN = 'report-once-token-' + 's'.repeat(24);
const LEAD_RAW = 'lead-thread';
const LEAD = 'lead-live';

const REPORT_TEXT = [
  '# Worker report',
  '',
  'Fixed at `src/alpha.js:12` and src/beta.ts:340.',
  'See (lib/gamma.mjs:7) too.',
].join('\n');
// The same report after the worker corrects it: a DIFFERENT final text must still arrive.
const CHANGED_TEXT = [
  '# Worker report',
  '',
  'Fixed at `src/alpha.js:12` and src/beta.ts:340 -- corrected after review.',
  'See (lib/gamma.mjs:7) too.',
].join('\n');

const STATE = { dir: null, rows: [], statusFor: () => ({ status: 'working', generation: 1 }) };
const realWaitForWorkers = obs.waitForWorkers;

function sha256(text) { return crypto.createHash('sha256').update(text, 'utf8').digest('hex'); }

function reportPathFor(id) { return path.join(STATE.dir, 'worker-reports', `${id}.md`); }

function writeReportFile(id, text) {
  fs.mkdirSync(path.join(STATE.dir, 'worker-reports'), { recursive: true });
  fs.writeFileSync(reportPathFor(id), text);
}

// A durable worker row in the shape the API reads.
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
    route_alias: '',
    model: '',
    ...over,
  };
}

function rowOf(id) { return STATE.rows.find((row) => row.ctm_session_id === id) || null; }
function stampOf(id) { return JSON.parse(rowOf(id).runtime_json); }

// The status the reader answers with. `provisional` is the live worker's interim report
// (delegate-worker's report_provisional), which is NOT a final status -- but it is still a hand-over.
function statusPayload(id, { provisional = false, generation = 1 } = {}) {
  return {
    status: 'report_ready',
    generation,
    report_path: reportPathFor(id),
    report_present: true,
    report_source: 'report',
    report_provisional: provisional,
    report_citation_rows: 1,
    report_chars: REPORT_TEXT.length,
    exitCode: null,
  };
}

// A stub handle for the wait branches: it answers 'timeout' at once, so nothing ever sleeps.
function timingOutHandle() {
  return {
    promise: Promise.resolve({ why: 'timeout', workerId: null, detail: null, decisions: [] }),
    release() {},
    setGeneration() {},
  };
}

// Memda's lead-view rule (lib/api/sessions/parts/01-functions.js, the comment above
// report_previously_delivered): report_text is emitted iff report_previously_delivered is false. A
// response DELIVERS the report when it carries text and leaves that flag false -- the one count the
// fix changes.
function deliveredText(body) {
  const hasText = !!body && typeof body.report_text === 'string' && body.report_text.length > 0;
  return hasText && body.report_previously_delivered !== true;
}

test.before(() => {
  STATE.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'report-once-'));
  STATE.savedToken = process.env.CTM_TOKEN;
  process.env.CTM_TOKEN = RUNTIME_TOKEN;
  functions1.configure({
    sendJsonResponse: (res, statusCode, payload) => { res.statusCode = statusCode; res.body = payload; },
    readJsonRequestBody: async () => ({}),
    fs,
    // A lead that is not in memory and has no agent_sessions row: no hook probe, so the wait branches
    // park on the stub handle instead of answering hook-armed.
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
      getWorkerSession: (id) => rowOf(id),
      getAgentSessionByCtmId: () => null,
      listWorkerSessionsByParent: (parent) => STATE.rows.filter((row) => row.parent_ctm_session_id === parent),
      updateWorkerSession: (id, patch = {}) => {
        const row = rowOf(id);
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
  fs.rmSync(STATE.dir, { recursive: true, force: true });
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

// The single-id route: a plain status read (no wait_ms) keeps the reader's own payload.
async function driveStatus(id, query = 'include_report=1') {
  const { req, res, url } = fakeReqRes(`/api/sessions/${id}/worker-status?${query}`);
  await functions1.handleWorkerStatus(req, res, id, url);
  assert.equal(res.statusCode, 200, `status read answered ${res.statusCode}: ${JSON.stringify(res.body)}`);
  return res.body;
}

async function driveWholeSet(query) {
  const { req, res, url } = fakeReqRes(`/api/sessions/workers/wait?${query}`);
  await functions1.handleWorkersWait(req, res, url);
  assert.equal(res.statusCode, 200, `whole-set wait answered ${res.statusCode}: ${JSON.stringify(res.body)}`);
  return res.body;
}

const WHOLE_SET = `lead_agent_session_id=${LEAD_RAW}&wait_ms=1000&watch=off&include_report=1`;

// ── provisional hand-over, then the terminal repeat ─────────────────────────────────────────────────────────────────────────────

test('a PROVISIONAL report_ready read serves the text and stamps generation + sha256', async () => {
  waitPayload._resetForTest();
  const id = crypto.randomUUID();
  writeReportFile(id, REPORT_TEXT);
  STATE.rows = [workerRow(id)];
  STATE.statusFor = () => statusPayload(id, { provisional: true });

  const body = await driveStatus(id);
  assert.equal(body.report_text, REPORT_TEXT, 'the interim text is served');
  assert.equal(body.report_previously_delivered, false, 'this read IS the hand-over');
  const stamp = stampOf(id);
  assert.equal(stamp.report_delivered_generation, 1, 'the generation is stamped');
  assert.equal(stamp.report_delivered_sha256, sha256(REPORT_TEXT), 'and the content hash beside it');
});

test('the terminal read of the SAME text answers report_previously_delivered:true', async () => {
  waitPayload._resetForTest();
  const id = crypto.randomUUID();
  writeReportFile(id, REPORT_TEXT);
  STATE.rows = [workerRow(id)];
  STATE.statusFor = () => statusPayload(id, { provisional: true });
  assert.equal((await driveStatus(id)).report_previously_delivered, false);

  // The worker's process exits: the same report file, no longer provisional.
  STATE.statusFor = () => statusPayload(id, { provisional: false });
  const terminal = await driveStatus(id);
  assert.equal(terminal.status, 'report_ready');
  assert.equal(terminal.report_previously_delivered, true, 'the provisional hand-over already delivered it');
  assert.equal(typeof terminal.report_text, 'string', 'the reader is unchanged: the flag, not the text, is the lead gate');
});

// ── a corrected final report ─────────────────────────────────────────────────────────────────────────────────────

test('a DIFFERENT final report is delivered again and re-stamps', async () => {
  waitPayload._resetForTest();
  const id = crypto.randomUUID();
  writeReportFile(id, REPORT_TEXT);
  STATE.rows = [workerRow(id)];
  STATE.statusFor = () => statusPayload(id, { provisional: true });
  assert.equal((await driveStatus(id)).report_previously_delivered, false);
  assert.equal(stampOf(id).report_delivered_sha256, sha256(REPORT_TEXT));

  // The worker corrects its report before exiting: the new text is mail the lead has not seen.
  writeReportFile(id, CHANGED_TEXT);
  STATE.statusFor = () => statusPayload(id, { provisional: false });
  const corrected = await driveStatus(id);
  assert.equal(corrected.report_text, CHANGED_TEXT, 'the corrected report arrives');
  assert.equal(corrected.report_previously_delivered, false, 'and it is not mistaken for the delivered one');
  assert.equal(stampOf(id).report_delivered_sha256, sha256(CHANGED_TEXT), 'the stamp follows the text');

  // ...and the read after THAT one is a repeat again.
  assert.equal((await driveStatus(id)).report_previously_delivered, true);
});

// ── a legacy row ─────────────────────────────────────────────────────────────────────────────────────

test('a legacy row (generation stamped, no sha) keeps today\'s answer', async () => {
  waitPayload._resetForTest();
  const id = crypto.randomUUID();
  writeReportFile(id, REPORT_TEXT);
  // Exactly a row from before the content hash: the generation stamp and no content hash.
  STATE.rows = [workerRow(id, {
    terminal_status: 'report_ready', terminal_at: '2026-11-17T00:00:00.000Z',
    runtime_json: JSON.stringify({ generation: 1, report_delivered_generation: 1 }),
  })];
  STATE.statusFor = () => statusPayload(id, { provisional: false });

  const same = await driveStatus(id);
  assert.equal(same.report_previously_delivered, true, 'a stamped generation still reads as delivered');
  assert.equal('report_delivered_sha256' in stampOf(id), false, 'and the legacy row is left exactly as it was');

  // The other half of today's answer: a stamp BEHIND the read's generation is not delivered.
  const resumed = crypto.randomUUID();
  writeReportFile(resumed, REPORT_TEXT);
  STATE.rows = [workerRow(resumed, {
    terminal_status: 'report_ready', terminal_at: '2026-11-17T00:00:01.000Z',
    runtime_json: JSON.stringify({ generation: 2, report_delivered_generation: 1 }),
  })];
  STATE.statusFor = () => statusPayload(resumed, { provisional: false, generation: 2 });
  const fresh = await driveStatus(resumed);
  assert.equal(fresh.report_previously_delivered, false, 'generation 2 was never delivered');
  assert.equal(stampOf(resumed).report_delivered_generation, 2);
  assert.equal(stampOf(resumed).report_delivered_sha256, sha256(REPORT_TEXT));
});

// ── the whole-set wait's own selection, and the kill switch ────────────────────────────────────────

// The shared fixture: the provisional read hands the report over, then the worker exits with the same
// report file -- exactly the hand-over that used to happen twice.
async function provisionalThenTerminal(id) {
  writeReportFile(id, REPORT_TEXT);
  STATE.rows = [workerRow(id)];
  STATE.statusFor = () => statusPayload(id, { provisional: true });
  const first = await driveStatus(id);
  assert.equal(first.report_previously_delivered, false);
  assert.equal(stampOf(id).report_delivered_sha256, sha256(REPORT_TEXT), 'the provisional read stamped the content');
  const stampedRuntime = rowOf(id).runtime_json; // the stamp the read just wrote, carried onto the terminal row
  STATE.rows[0] = workerRow(id, {
    terminal_status: 'report_ready', terminal_at: '2026-11-17T00:00:00.000Z', runtime_json: stampedRuntime,
  });
  STATE.statusFor = () => statusPayload(id, { provisional: false });
  return id;
}

test('the whole-set wait does not re-select a worker whose identical report was handed over provisionally', async () => {
  waitPayload._resetForTest();
  const id = crypto.randomUUID();
  await provisionalThenTerminal(id);
  obs.waitForWorkers = timingOutHandle;

  const body = await driveWholeSet(WHOLE_SET);
  assert.equal(body.woke_on, 'timeout', 'the terminal receipt is mail this lead already has');
  assert.equal('worker' in body, false, 'no worker payload is handed over either');

  // ...but a report that CHANGED after the hand-over is new mail: it is selected again.
  writeReportFile(id, CHANGED_TEXT);
  const changed = await driveWholeSet(WHOLE_SET);
  assert.equal(changed.woke_on, 'terminal');
  assert.equal(changed.worker.ctm_session_id, id);
  assert.equal(changed.worker.report_text, CHANGED_TEXT);
  assert.equal(changed.worker.report_previously_delivered, false);
});

test('CTM_WORKER_WAIT_REAP_ONCE=0 keeps today\'s behaviour for the whole rule', async () => {
  waitPayload._resetForTest();
  const id = crypto.randomUUID();
  writeReportFile(id, REPORT_TEXT);
  STATE.rows = [workerRow(id)];
  STATE.statusFor = () => statusPayload(id, { provisional: true });
  obs.waitForWorkers = timingOutHandle;
  const saved = process.env.CTM_WORKER_WAIT_REAP_ONCE;
  try {
    process.env.CTM_WORKER_WAIT_REAP_ONCE = '0';
    // OFF is HEAD, stamp and all: a provisional read hands the text over but writes NO stamp.
    const provisional = await driveStatus(id);
    assert.equal(provisional.report_text, REPORT_TEXT, 'the interim text is still served');
    assert.equal(provisional.report_previously_delivered, false);
    assert.equal('report_delivered_generation' in stampOf(id), false, 'a non-final read stamps nothing');
    assert.equal('report_delivered_sha256' in stampOf(id), false);

    // ...so the terminal read of the SAME text is mail again: today's answer, not the content-hash rule's.
    STATE.statusFor = () => statusPayload(id, { provisional: false });
    const terminal = await driveStatus(id);
    assert.equal(terminal.report_text, REPORT_TEXT);
    assert.equal(terminal.report_previously_delivered, false, 'OFF cannot dedup by content');
    assert.equal(stampOf(id).report_delivered_generation, 1, 'the final read stamps the generation alone');
    assert.equal('report_delivered_sha256' in stampOf(id), false, 'and writes no content hash');
    assert.equal((await driveStatus(id)).report_previously_delivered, true, 'the repeat is the old answer');

    // The whole-set wait keeps today's predicate too: no consumed/ack, so the row is selected again.
    const off = await driveWholeSet(WHOLE_SET);
    assert.equal(off.woke_on, 'terminal');
    assert.equal(off.worker.ctm_session_id, id);
  } finally {
    if (saved === undefined) delete process.env.CTM_WORKER_WAIT_REAP_ONCE;
    else process.env.CTM_WORKER_WAIT_REAP_ONCE = saved;
  }
  // ON (the default, restored above) is the first two cases over the very same shape: the provisional read
  // stamps generation + sha, so the terminal read is a repeat and the whole-set wait stays parked.
  waitPayload._resetForTest();
  const onId = crypto.randomUUID();
  await provisionalThenTerminal(onId);
  assert.equal((await driveWholeSet(WHOLE_SET)).woke_on, 'timeout');
});

// ── meta ─────────────────────────────────────────────────────────────────────────────────

test('meta: 10 alternating status/wait reads across provisional -> terminal deliver the text exactly once', async () => {
  waitPayload._resetForTest();
  const id = crypto.randomUUID();
  writeReportFile(id, REPORT_TEXT);
  STATE.rows = [workerRow(id)];
  STATE.statusFor = () => statusPayload(id, { provisional: true });
  obs.waitForWorkers = timingOutHandle;

  const responses = [];
  for (let i = 0; i < 10; i += 1) {
    // Reads 5..10 happen after the worker's process exits: same report file, no longer provisional.
    if (i === 4) STATE.statusFor = () => statusPayload(id, { provisional: false });
    responses.push(i % 2 === 0
      ? await driveStatus(id) // single-id status read
      : await driveStatus(id, `wait_ms=1000&lead_agent_session_id=${LEAD_RAW}&watch=off&include_report=1`));
  }
  const deliveries = responses.filter(deliveredText);
  assert.equal(deliveries.length, 1,
    `the report text is handed over exactly once, got ${deliveries.length}: ${JSON.stringify(responses.map((r) => [r.status, r.report_previously_delivered, (r.report_text || '').slice(0, 12)]))}`);
  assert.equal(deliveries[0].report_text, REPORT_TEXT);
  assert.equal(responses[9].report_previously_delivered, true, 'the tenth read is still a repeat');
});

// ── a delivery by the worker-watch hook ───────────────────────────────────────────────────────────────────────────
//
// Every case above dedups against CTM's own record of a delivery (the in-memory map / the durable delivery stamp),
// which only ever hears about a delivery that ran through a READ. The worker-watch hook is a
// separate process: it prints "Worker <id> <status>: report <path>" and writes the shared
// `.delivered` marker, and nothing here recorded it -- so the wait woke the lead on a fact it already
// had, so the report was handed over a second time (the same report re-sent to a lead the hook
// had already woken). The rule: once per worker generation, whichever
// path delivered first.

test('a fact the worker-watch hook already delivered is not answered with, and not re-sent', async () => {
  waitPayload._resetForTest();
  const id = crypto.randomUUID();
  writeReportFile(id, REPORT_TEXT);
  STATE.rows = [workerRow(id, { terminal_status: 'report_ready', terminal_at: '2026-11-17T00:00:00.000Z' })];
  STATE.statusFor = () => statusPayload(id);
  obs.waitForWorkers = timingOutHandle;
  // The watcher's own write, in the watcher's own format (the same writer the read path uses).
  assert.equal(await ww.markDeliveredByRead(getDataDir(), LEAD, id, 1, Date.now()), true,
    'the hook has handed this lead this worker\'s fact');

  // The whole-set wait: the fact is mail this lead already has, so nothing answers with it.
  const set = await driveWholeSet(WHOLE_SET);
  assert.equal(set.woke_on, 'timeout', 'a delivered terminal worker is not selected again');
  assert.equal('worker' in set, false, 'and no worker payload rides the answer');

  // The single-id read still answers -- the lead asked about THIS worker -- with the location and the
  // digest, never the text. The read must NAME the owning lead: the marker is per (lead, worker,
  // generation), and a callerless read proves no ownership.
  const read = await driveStatus(id, `include_report=1&lead_agent_session_id=${LEAD_RAW}`);
  assert.equal('report_text' in read, false, 'the text the hook already announced is not sent a second time');
  assert.equal(read.report_already_returned, true);
  assert.equal(read.report_sha256, sha256(REPORT_TEXT));
  assert.equal(read.report_path, reportPathFor(id), 'the location is still named');
  assert.equal(read.report_previously_delivered, false,
    'the delivery stamp speaks for READS only; no read delivered this one -- both keys are facts about the same delivery');

  // A CALLERLESS read records nothing, so it still hands the text over: this is the ownership proof
  // the whole rule rests on, not a second rule.
  waitPayload._resetForTest();
  const anonymous = await driveStatus(id);
  assert.equal(anonymous.report_text, REPORT_TEXT, 'no caller identity, no delivery -- the text is served');
});
