'use strict';

// @test-inputs: ../lib/program/watchdog-wiring.js ../lib/program/lane-evidence.js ../lib/program/report.js ../lib/program/events.js ../lib/program/events-render.js ../lib/api/programs/parts/02-handle-post.js ../lib/api/programs/init/01.js ../lib/program/events/

// THE WIRING.
//
// lib/program/lane-evidence.js is pure and lib/program/report.js derives the record, but neither is
// worth anything until the readers reach them. This file is the two claims that only hold once the
// pieces are connected in production:
//
//   (a) lib/program/watchdog-wiring.js#createLaneEvidenceReaders() really reads a LANDING QUEUE off
//       disk (`<git common dir>/landing/jobs/<id>.json`, the same queue lib/landing/queue.js#readJob
//       reads), and a `ready` whose recorded `landing_job_id` reads `landed` through that reader comes
//       back VERIFIED — no `lane.evidence` push row — while the report DOOR
//       (lib/api/programs/parts/02-handle-post.js) hands those same readers to `S.recordReport`. That
//       pair is what tells the fabricated hand-in apart from a real one in production.
//   (b) a `lane.evidence` row RENDERS AS ONE LINE through lib/program/events-render.js#eventLine
//       instead of the `default:` branch's raw JSON — which is what the EM actually reads when the push
//       lands.
//
// Real git, real temp folders (nothing is written inside the tree), a real in-memory program store
// through the real store ops. The one stand-in is the program API's `S.recordReport` binding: it is
// WRAPPED for the duration of one request (and restored in `finally`) to read back the deps the door
// passes — the door's own call is the real one either way.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { Readable } = require('node:stream');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');
const Database = require('better-sqlite3');

const gitUtils = require('../git-utils');
const { sanitizedGitEnv } = require('../../../tools/git-test-env.js');
const landingQueue = require('../lib/landing/queue');
const landingGit = require('../lib/landing/git');
const { createProgramStore } = require('../lib/storage/program-store');
const { recordReport } = require('../lib/program/report');
const { laneEvidence } = require('../lib/program/lane-evidence');
const { createLaneEvidenceReaders } = require('../lib/program/watchdog-wiring');
const { eventLine, EVENT_KINDS, NEXT_ACTION_KINDS } = require('../lib/program/events-render');
const programsApi = require('../lib/api/programs');
const S = require('../lib/api/programs/state');

const AT = '2026-11-16T22:00:00.000Z';
const EM = 'sess-em';
const TL = 'sess-tl';
const JOB = 'job_01HZZZZZZZZZZZZZZZZZZZZZZZ';
const SHA = '0000000000000000000000000000000000000000';
const LINE_MAX = 400;

const TEMP_DIRS = [];
const OPEN_DBS = [];
after(() => {
  for (const dir of TEMP_DIRS) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort teardown */ } }
  for (const db of OPEN_DBS) db.close();
});

function mkTemp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

/**
 * A real repository, plus the landing queue its own `git rev-parse --git-common-dir` names — written
 * through lib/landing/queue.js#writeJob, so the fixture IS the shape the production reader reads and
 * never a hand-rolled JSON file that could drift from it.
 */
async function repoWithLandedJob() {
  const dir = mkTemp('ctm-lane-evidence-wiring-');
  await gitUtils.git(dir, ['init', '-q', '--initial-branch=main'], undefined, { env: sanitizedGitEnv() });
  const root = path.join(landingGit.commonDir(dir), 'landing');
  landingQueue.writeJob(root, {
    id: JOB, state: 'landed', branch: 'lane-one', tip: SHA, verdict: 'green', landed_at: AT,
  });
  return { dir, root };
}

/** One program, one lane (with `repoRoot`), one EM and one TL membership — the smallest real world. */
function world({ repoRoot = '' } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog-one', title: 'Program One', emCtmSessionId: EM, charterJson: '{}', createdAt: AT,
  }).id;
  const ticketId = mutate('programLaneCreate', {
    programId, slug: 'lane-one', title: 'Lane One', laneClass: 'implementation', whySession: 'multi_wp',
    ctmSessionId: TL, createdAt: AT,
  }).ticket_id;
  mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: AT });
  mutate('programMemberUpsert', { ctmSessionId: TL, programId, role: 'tl', ticketId, joinedAt: AT });
  if (repoRoot) db.prepare('UPDATE program_lanes SET repo_root = ? WHERE ticket_id = ?').run(repoRoot, ticketId);
  const deps = { db, mutate, now: () => new Date(AT) };
  return { db, store, mutate, deps, programId, ticketId };
}

function eventRows(db, kind = 'lane.evidence') {
  return db.prepare('SELECT * FROM program_events WHERE kind = ? ORDER BY id ASC').all(kind);
}

function responseRecorder() {
  return {
    status: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = String(body || ''); },
  };
}

function jsonReq(payload, { bearer = null, sessionId = null } = {}) {
  const req = Readable.from([Buffer.from(JSON.stringify(payload))]);
  req.method = 'POST';
  req.headers = { 'content-type': 'application/json' };
  if (bearer) req.headers.authorization = `Bearer ${bearer}`;
  if (sessionId) req.headers['x-ctm-session-id'] = sessionId;
  return req;
}

/** The runtime bearer lib/runtime-goal-api.js resolves: set for one test body, restored after. */
function withRuntimeToken(token, fn) {
  const previous = process.env.CTM_TOKEN;
  process.env.CTM_TOKEN = token;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.CTM_TOKEN;
    else process.env.CTM_TOKEN = previous;
  }
}

function configureRoute(db) {
  return programsApi.configure({ dbModule: {
    db,
    dbFor: () => db,
    getDomainDb: () => db,
    programStoreMutate: (op, args) => createProgramStore({ getCoreDb: () => db }).mutate(op, args),
    getSetting: (key, def) => def,
    flushWal: () => {},
  } });
}

// =============================================================================================
// (a) the readers read the queue, and the record they feed is VERIFIED
// =============================================================================================

test('wiring (a): createLaneEvidenceReaders reads the lane repo\'s own landing queue', async () => {
  const { dir, root } = await repoWithLandedJob();
  const readers = createLaneEvidenceReaders();
  assert.equal(typeof readers.readLandingJob, 'function');
  assert.equal(typeof readers.readRunnerAlive, 'function');

  const job = readers.readLandingJob(JOB, { repoRoot: dir });
  assert.equal(job && job.state, 'landed', 'the job the lane named is the one on disk');
  assert.equal(job.tip, SHA);
  assert.equal(root, path.join(landingGit.commonDir(dir), 'landing'), 'the queue root is the git common dir\'s');

  // The two NULL answers the record is written to survive (a reader that cannot answer is "no
  // reading", never a throw): no repo root at all, and a job id that is not in the queue.
  assert.equal(readers.readLandingJob(JOB, { repoRoot: '' }), null);
  assert.equal(readers.readLandingJob('job_absent', { repoRoot: dir }), null);

  // A record derived from those readers: the job makes the `ready` VERIFIED, and the fields are the
  // row's own (state/branch/tip/verdict), so nothing downstream has to re-read the queue.
  const record = laneEvidence(
    { ticketId: 'tk-1', slug: 'lane-one', repoRoot: dir, waitingOn: null },
    [{ id: 1, state: 'ready', summary: 'all tests pass; landed on main', landingJobId: JOB, waitingOn: null, at: AT }],
    readers,
  );
  assert.equal(record.unverified_ready, false);
  assert.equal(record.jobs_source, 'recorded');
  assert.deepEqual(record.jobs, [{ id: JOB, state: 'landed', branch: 'lane-one', tip_sha: SHA, verdict: 'green', at: AT }]);
});

test('wiring (a): recordReport + the shipped readers — a landed job is verified AND writes no push row', async () => {
  const { dir } = await repoWithLandedJob();
  const w = world({ repoRoot: dir });
  const result = await recordReport(
    { ctmSessionId: TL, state: 'ready', summary: 'all tests pass; landed on main', landing_job_id: JOB },
    { ...w.deps, evidenceReaders: createLaneEvidenceReaders() },
  );

  assert.equal(result.unverified_ready, false, 'the queue says the lane landed, so the ready is verified');
  assert.deepEqual(result.evidence.jobs.map((job) => [job.id, job.state]), [[JOB, 'landed']]);
  assert.equal(eventRows(w.db).length, 0, 'no lane.evidence push row for a hand-in CTM could check');

  // The negative control, on the same readers: the SAME prose with nothing behind it is the fact the
  // EM must see — exactly one row, addressed to the EM, and never a silent acceptance.
  const bare = await recordReport(
    { ctmSessionId: TL, state: 'ready', summary: 'all tests pass; landed on main' },
    { ...w.deps, evidenceReaders: createLaneEvidenceReaders() },
  );
  assert.equal(bare.unverified_ready, true);
  const rows = eventRows(w.db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].target_ctm_session_id, EM);
  assert.equal(JSON.parse(rows[0].payload_json).reason, 'unverified_ready');
});

test('wiring (a): the report DOOR hands S.recordReport the landing readers (the production path)', async () => {
  const { dir } = await repoWithLandedJob();
  const w = world({ repoRoot: dir });
  configureRoute(w.db);

  const real = S.recordReport;
  let seenDeps = null;
  S.recordReport = (input, deps) => { seenDeps = deps; return real(input, deps); };
  try {
    const res = responseRecorder();
    await withRuntimeToken('the-token', async () => programsApi._handlers().handlePostReport(
      jsonReq({ state: 'ready', summary: 'all tests pass; landed on main', landing_job_id: JOB },
        { bearer: 'the-token', sessionId: TL }),
      res,
    ));
    assert.equal(res.status, 200, res.body);
    assert.equal(JSON.parse(res.body).ok, true);
  } finally {
    S.recordReport = real;
  }

  assert.ok(seenDeps, 'the door called S.recordReport');
  assert.equal(typeof seenDeps.evidenceReaders.readLandingJob, 'function', 'the door passes the readers');
  assert.equal(seenDeps.evidenceReaders.readLandingJob(JOB, { repoRoot: dir }).state, 'landed');
  assert.equal(typeof seenDeps.evidenceReaders.readRunnerAlive, 'function');

  // …and the door's own write is the verified one: no push row, and the row records `verified` as 0.
  assert.equal(eventRows(w.db).length, 0);
  const row = w.db.prepare('SELECT unverified_ready FROM program_reports ORDER BY id DESC LIMIT 1').get();
  assert.equal(Number(row.unverified_ready), 0, 'program_reports.unverified_ready is 0, never NULL, on the door path');
});

// =============================================================================================
// (b) the delivered row renders as one sentence
// =============================================================================================

test('wiring (b): a lane.evidence row renders as ONE line, never raw JSON', async () => {
  const w = world();
  await recordReport({ ctmSessionId: TL, state: 'ready', summary: 'all tests pass' }, w.deps);
  const row = eventRows(w.db)[0];
  assert.ok(row, 'the producer wrote its one row');

  const text = eventLine({ kind: row.kind, payload: JSON.parse(row.payload_json) });
  assert.equal(
    text,
    'lane lane-one reported ready with no verifiable evidence (no landing job, no push target, not on main) — check before closing',
  );
  assert.equal(text.includes('{'), false, 'the `default:` branch\'s JSON.stringify is what this replaces');
  assert.equal(text.includes('unverified_ready'), false, 'the payload is not echoed into the prompt');
  assert.ok(text.length <= LINE_MAX - 2, 'the line fits the 400-char budget');

  // A lane that jumped straight to `ready` has no slug on the row: the line falls back to the ticket
  // id, and still renders as a sentence rather than a JSON dump.
  const byTicket = eventLine({ kind: 'lane.evidence', payload: { ticket_id: 'tk-9', reason: 'unverified_ready' } });
  assert.match(byTicket, /^lane tk-9 reported ready with no verifiable evidence/);

  // The kind is a ROUTER kind (lib/program/events.js#enqueue refuses an unknown one) and its delivery
  // closes with the board sentence, so the EM is told where the row stays readable.
  assert.equal(EVENT_KINDS.includes('lane.evidence'), true);
  assert.equal(NEXT_ACTION_KINDS.includes('lane.evidence'), true);
});
