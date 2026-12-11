'use strict';

// `memda_landing_status` must return a BOUNDED agent view.
//
// A `GET /api/landing/status` body can grow large enough (every job is the full record with its
// whole `gate` object, plus a `forSession` view per live session) to blow Claude Code's tool-result
// limit, so the agent cannot read its own job. The fixtures below are a 2-job sample of that shape,
// embedded as literals, so this file needs no network, no CTM and no port: the single CTM call is
// stubbed as `{ landingStatus: async () => body }`.
//
// Coverage: a bounded 50-job projection + omitted count, only the caller's own
// forSession entry rides in `mine`, one job's full record, outsideFailing capped at 20 with
// its total, an unknown job id, the limit clamp/default, the row selection order,
// (memda_landing_conflicts output unchanged, read off the RAW body).

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const {
  LANDING_STATUS_MAX_CHARS,
  LANDING_STATUS_DEFAULT_LIMIT,
  LANDING_STATUS_MAX_LIMIT,
  fetchLandingStatusRaw,
  projectLandingStatus,
  projectLandingJob,
  executeLandingStatus,
  executeLandingConflicts,
} = require('../lib/landing-mcp-tools');

const CALLER_SESSION = '00000000-0000-4000-8000-000000000099';
const SAMPLE_REPO = '/home/user/repo/.git';

// The sample's job 0: state `failed`, reason `train_only`, a 32-entry
// `gate.intersection.outsideFailing`, and the large `gate` object that makes the response body huge.
const SAMPLE_JOB = {"id":"01examplejob0000","branch":"example/branch","tip":"0123456789abcdef0123456789abcdef01234567","title":"example title","state":"failed","reason":"train_only","priority":"normal","priorityReason":null,"preemptions":0,"stopRequest":null,"base":"0123456789abcdef0123456789abcdef01234561","train":"0123456789abcdef0123456789abcdef01234562","tree":"0123456789abcdef0123456789abcdef01234563","verdict":"FAIL","conflictPreview":null,"triage":null,"retryAfterTargetMoves":false,"retryNotBefore":null,"inconclusiveAttempts":0,"submittedBy":{"session":"00000000-0000-4000-8000-000000000000","pid":3113434,"cwd":"/home/user/src/tools/.claude/worktrees/example-lane"},"timestamps":{"queued":"2026-11-13T13:46:41.858Z","started":"2026-11-13T15:04:44.587Z","gated":"2026-11-13T18:41:14.359Z"},"gateLog":"/home/user/src/tools/.git/landing/logs/01examplejob0000.log","batch":{"id":"b-01examplebatch000000000001","members":["01examplejob0000"],"attempt":2,"index":0},"gate":{"mode":"broad","planBase":"0123456789abcdef0123456789abcdef01234561","files":{"contract":2,"unit":"logical-file","evidence":"validated","required":4052,"covered":4052,"missing":0,"byVerdict":{"PASS":3487,"FAIL":32,"FLAKY":1,"QUARANTINED":0,"SKIPPED":5,"CANCELLED":0,"CACHED":527,"INCONCLUSIVE":0},"cacheDecisions":{"no-entry":1340,"bundle":1609,"recent-flake":60,"ineligible-resource":394,"ineligible-tier":72,"unknown-authority":39,"hit":527,"quarantine":11}},"selected":4052,"executed":null,"cached":527,"missReasons":{"unknown source authority":1},"fallbackReason":null,"intersection":{"shadow":true,"mode":"fallback","reason":"no_base_proof","sizes":null,"plannerMs":null,"sHash":null,"outsideFailing":["tests/adopted-launch-environment.test.js","tests/agent-ui-primitives-parity.test.js","tests/approval-held-supersession-contract.test.js","tests/async-semaphore.test.js","tests/background-llm.test.js","tests/canonical-event-hydration-chunker.test.js","tests/claude-stale-width-detector.test.js","tests/cloudflare-access.test.js","tests/codex-resume-loading-server.test.js","tests/codex-transient-restore-sanitize.test.js","tests/conv-degraded-envelope.test.js","tests/conversation-provenance-lint.test.js","tests/create-accepted-frame.test.js","tests/db-owner-op-quarantine.test.js","tests/domain-tagging-gate.test.js","tests/fetch-resilience-ratchet.test.js","tests/generation-scoped-map.test.js","tests/geometry-revoke-grace.test.js","tests/hidden-driver-raf-sites.test.js","tests/host-runtime-compatibility.test.js","tests/image-ack-storm.test.js","tests/input-readiness-estimator.test.js","tests/landing-ctm-view.test.js","tests/launch-plan-pool.01.test.js","tests/live-rows-serializer.test.js","tests/main-thread-lint-cli-only-require.test.js","tests/micro-flap-mismatch-escape.test.js","tests/model-host-receipt.test.js","tests/named-interval-registry.test.js","tests/park-relaunch-policy.test.js","tests/phone-owner-upload-forward.test.js","tests/program-batch-verdict.test.js"]}},"gateExecution":{"id":"00000000-0000-4000-8000-000000000001","state":"finished","startedAt":1794589714641,"finishedAt":1794595273657,"logPath":"/home/user/src/tools/.git/landing/logs/01examplejob0000.log","trainId":"01examplejob0000"},"position":null,"hold":null,"attention":null,"trains_ahead":null,"eta_s":null,"eta_p90_s":null};

const SAMPLE_FOR_SESSION_ENTRY = {"jobId":null,"state":null,"position":null,"total":7,"eta_s":null,"eta_p90_s":null,"trainsAhead":null,"conflictPreview":null,"batch":null,"gateExecution":null,"radar":{"max":null,"with":[]}};

const SAMPLE_QUEUE = {"depth":7,"order":["01examplejob0001","01examplejob0002","01examplejob0003","01examplejob0004","01examplejob0005","01examplejob0006","01examplejob0007"]};

const SAMPLE_RUNNER = {"pid":3177832,"jobId":null,"host":"example-host","startedAt":"2026-11-13T08:20:18.816Z","heartbeatAt":"2026-11-13T21:18:26.455Z","alive":true,"script":"/opt/example/land.js","expectedScript":"/opt/example/land.js","stale":false};

const SAMPLE_RADAR = {"max":"L0","atLeastL2":0,"unknown":0,"pairs":[],"branches":[]};

// --- fixtures ---------------------------------------------------------------------------------

function clone(value) { return JSON.parse(JSON.stringify(value)); }

function sampleForSessionEntry() { return clone(SAMPLE_FOR_SESSION_ENTRY); }

function sampleBody() {
  return {
    ok: true,
    repo: SAMPLE_REPO,
    queue: clone(SAMPLE_QUEUE),
    runner: clone(SAMPLE_RUNNER),
    radar: clone(SAMPLE_RADAR),
    jobs: [clone(SAMPLE_JOB)],
    forSession: { [CALLER_SESSION]: sampleForSessionEntry() },
  };
}

// Every other session's full id: only the 8-character `submitter` prefix may ever surface,
// so a full id appearing in the view is proof the forSession map leaked.
function otherSessionId(i) {
  return `00000000-0000-4000-8000-${String(1000 + i).padStart(12, '0')}`;
}

// The synthetic body: `count` jobs cloned from the sample's failed job (each carrying the whole
// `gate` object) plus `sessions` forSession entries, the caller's own among them.
function manyJobBody(count, sessions) {
  const jobs = [];
  for (let i = 0; i < count; i++) {
    const job = clone(SAMPLE_JOB);
    job.id = `job-${String(i).padStart(3, '0')}`;
    job.branch = `example/branch-${i}`;
    job.submittedBy.session = i === 0 ? CALLER_SESSION : otherSessionId(i);
    job.timestamps = { queued: `2026-11-13T00:${String(i % 60).padStart(2, '0')}:00.000Z` };
    jobs.push(job);
  }
  const forSession = {};
  for (let i = 0; i < sessions; i++) {
    const entry = sampleForSessionEntry();
    entry.jobId = `job-${String(i).padStart(3, '0')}`;
    forSession[i === 0 ? CALLER_SESSION : otherSessionId(i)] = entry;
  }
  return {
    ok: true,
    repo: SAMPLE_REPO,
    queue: { depth: count, order: jobs.map((job) => job.id) },
    runner: clone(SAMPLE_RUNNER),
    radar: clone(SAMPLE_RADAR),
    jobs,
    forSession,
  };
}

function jobRow(overrides = {}) {
  const job = clone(SAMPLE_JOB);
  job.gate.intersection.outsideFailing = [];
  delete job.gate.intersection.outsideFailingTotal;
  job.timestamps = {};
  job.hold = null;
  job.verdict = null;
  Object.assign(job, overrides);
  return job;
}

// --- tests ------------------------------------------------------------------------------------

describe('memda_landing_status: bounded agent view', () => {
  test('50 large jobs + 42 forSession entries project under the char ceiling with an honest omitted count', () => {
    const body = manyJobBody(50, 42);
    const view = projectLandingStatus(body, { session: CALLER_SESSION });

    assert.ok(
      JSON.stringify(view).length <= LANDING_STATUS_MAX_CHARS,
      `projection is ${JSON.stringify(view).length} chars, over the ${LANDING_STATUS_MAX_CHARS} ceiling`,
    );
    assert.equal(view.omitted.jobs, 50 - view.jobs.length);
    assert.ok(view.jobs.length > 0 && view.jobs.length <= LANDING_STATUS_MAX_LIMIT);
    // The 100k-char cause is gone: no row carries the full record.
    assert.equal(view.jobs[0].gate, undefined);
    assert.equal(view.jobs[0].gateLog, undefined);
  });

  test('mine is exactly the caller forSession entry; no forSession key and no other session leaks', () => {
    const body = manyJobBody(50, 42);
    const view = projectLandingStatus(body, { session: CALLER_SESSION });

    assert.deepEqual(view.mine, body.forSession[CALLER_SESSION]);
    assert.equal(Object.prototype.hasOwnProperty.call(view, 'forSession'), false);
    const serialized = JSON.stringify(view);
    for (let i = 1; i < 42; i++) {
      assert.equal(serialized.includes(otherSessionId(i)), false, `session ${i} leaked into the projection`);
    }
    // Rows carry only the 8-character submitter prefix, and exactly one row is the caller's.
    assert.ok(view.jobs.every((row) => row.submitter === null || row.submitter.replace(/^ext:[a-z]+:/, '').length <= 8));
    assert.deepEqual(view.jobs.filter((row) => row.mine).map((row) => row.id), ['job-000']);
  });

  test('the sample job full record keeps state/reason/gateLog, caps outsideFailing at 20 and keeps the total', () => {
    const body = sampleBody();
    const result = projectLandingJob(body, '01examplejob0000');

    assert.equal(result.ok, true);
    assert.equal(result.repo, SAMPLE_REPO);
    assert.equal(result.inspect, 'land inspect 01examplejob0000');
    assert.equal(result.job.state, 'failed');
    assert.equal(result.job.reason, 'train_only');
    assert.equal(typeof result.job.gateLog, 'string');
    assert.equal(result.job.gate.intersection.outsideFailing.length, 20);
    assert.equal(result.job.gate.intersection.outsideFailingTotal, 32);
    assert.deepEqual(result.job.gate.intersection.outsideFailing, SAMPLE_JOB.gate.intersection.outsideFailing.slice(0, 20));
    // The input is copied, never mutated.
    assert.equal(body.jobs[0].gate.intersection.outsideFailing.length, 32);
    assert.equal(body.jobs[0].gate.intersection.outsideFailingTotal, undefined);
  });

  test('an unknown job id is a typed job_not_found', () => {
    assert.deepEqual(projectLandingJob(sampleBody(), 'nope'), {
      ok: false,
      error: 'job_not_found',
      job: 'nope',
      next: 'land inspect nope',
    });
  });

  test('limit is clamped to 50 and a non-number falls back to the default 20', () => {
    const body = manyJobBody(60, 42);

    assert.equal(projectLandingStatus(body, { session: CALLER_SESSION, limit: 500 }).jobs.length, LANDING_STATUS_MAX_LIMIT);
    assert.equal(projectLandingStatus(body, { session: CALLER_SESSION, limit: 'x' }).jobs.length, LANDING_STATUS_DEFAULT_LIMIT);
    assert.equal(projectLandingStatus(body, { session: CALLER_SESSION }).jobs.length, LANDING_STATUS_DEFAULT_LIMIT);
    assert.equal(projectLandingStatus(body, { session: CALLER_SESSION, limit: 0 }).jobs.length, 1);
    assert.equal(projectLandingStatus(body, { session: CALLER_SESSION, limit: 5 }).jobs.length, 5);
  });

  test('active jobs first in queue order, then the caller terminal jobs, then the rest', () => {
    const body = {
      ok: true,
      repo: SAMPLE_REPO,
      queue: { depth: 3, order: ['j2', 'j1'] },
      runner: clone(SAMPLE_RUNNER),
      radar: clone(SAMPLE_RADAR),
      jobs: [
        jobRow({ id: 'j1', state: 'queued', submittedBy: { session: 'other-a' }, timestamps: { queued: '2026-11-13T10:00:00.000Z' } }),
        jobRow({ id: 'j2', state: 'queued', submittedBy: { session: 'other-b' }, timestamps: { queued: '2026-11-13T10:00:00.000Z' } }),
        jobRow({ id: 'j3', state: 'in_progress', submittedBy: { session: 'other-c' }, timestamps: { queued: '2026-11-13T10:00:00.000Z' } }),
        jobRow({ id: 'j4', state: 'failed', submittedBy: { session: CALLER_SESSION }, timestamps: { queued: '2026-11-12T00:00:00.000Z', gated: '2026-11-13T20:00:00.000Z' } }),
        jobRow({ id: 'j5', state: 'landed', submittedBy: { session: CALLER_SESSION }, timestamps: { queued: '2026-11-11T00:00:00.000Z' } }),
        jobRow({ id: 'j6', state: 'blocked', submittedBy: { session: 'other-d' }, timestamps: { queued: '2026-11-13T22:00:00.000Z' } }),
      ],
      forSession: { [CALLER_SESSION]: sampleForSessionEntry() },
    };
    const view = projectLandingStatus(body, { session: CALLER_SESSION });

    assert.deepEqual(view.jobs.map((row) => row.id), ['j2', 'j1', 'j3', 'j4', 'j5', 'j6']);
    assert.deepEqual(view.jobs.map((row) => row.mine), [false, false, false, true, true, false]);
    // `updatedAt` is the LATEST timestamp, and row fields are shaped as documented.
    assert.equal(view.jobs[3].updatedAt, '2026-11-13T20:00:00.000Z');
    assert.equal(view.jobs[5].updatedAt, '2026-11-13T22:00:00.000Z');
    assert.deepEqual(view.jobs[0].submitter, 'other-b');
    assert.equal(view.jobs[0].position, null);
    assert.equal(view.jobs[0].hold, null);
    assert.equal(view.omitted.jobs, 0);
  });

  // parity: `land status` now surfaces a MIRROR job whose forward the integrator holds as
  // top-level `state: 'held'` with the raw `forwarded.remoteHold` record beside it
  // (`queue-read-models.js#remoteHoldDetail`), and classifies it as HANDED-OFF — the raw record, not the
  // derived state word, is the test (`ctm-view.js#pickJob` ~:128). A held forwarded job therefore sorts
  // with the caller's other handed-off rows here too, never among the stranger rows, and its row shows
  // the hold the way `land status` does (`bin/land.js` ~:1336). Fixture jobs are synthetic and neutral.
  test('a forwarded job the integrator HOLDS sorts with the caller\'s handed-off rows and carries its hold', () => {
    const ME = 'session-1';
    const OTHER = 'session-2';
    const heldForwarded = {
      id: 'job-c', branch: 'branch-c', state: 'held',
      // The real body sets `hold = queue.remoteHoldDetail(job)`; `forwarded.remoteHold` is the raw record
      // the classification reads.
      hold: { reason: 'conflict', paths: ['a.js'], remote: true },
      remoteHold: { reason: 'conflict', paths: ['a.js'], remote: true },
      forwarded: { integrator: 'integrator-1', integratorJobId: 'job-i', remoteState: 'queued', remoteHold: { reason: 'conflict', paths: ['a.js'] } },
      submittedBy: { session: ME },
      timestamps: { started: '2026-12-02T00:00:00.000Z' },
    };
    const plainForwarded = {
      id: 'job-d', branch: 'branch-d', state: 'forwarded',
      forwarded: { integrator: 'integrator-1', integratorJobId: 'job-j', remoteState: 'queued' },
      submittedBy: { session: ME },
      timestamps: { started: '2026-12-01T00:00:00.000Z' },
    };
    const body = {
      ok: true,
      repo: SAMPLE_REPO,
      // The two runnable jobs keep their queue positions (the locally held one included).
      queue: { depth: 2, order: ['job-a', 'job-b'] },
      runner: clone(SAMPLE_RUNNER),
      radar: clone(SAMPLE_RADAR),
      jobs: [
        { id: 'job-a', branch: 'branch-a', state: 'queued', submittedBy: { session: ME }, timestamps: { queued: '2026-11-30T00:00:00.000Z' } },
        { id: 'job-b', branch: 'branch-b', state: 'queued', hold: { reason: 'conflict' }, submittedBy: { session: ME }, timestamps: { queued: '2026-11-30T01:00:00.000Z' } },
        heldForwarded,
        plainForwarded,
        { id: 'job-e', branch: 'branch-e', state: 'landed', verdict: 'PASS', submittedBy: { session: OTHER }, timestamps: { landed: '2026-12-03T00:00:00.000Z' } },
      ],
      forSession: { [ME]: sampleForSessionEntry() },
    };
    const view = projectLandingStatus(body, { session: ME });

    // job-c (held forwarded) sits with job-d (the caller's other handed-off row), ahead of the stranger's
    // landed row — not buried at the tail as an ordinary non-mine row.
    assert.deepEqual(view.jobs.map((row) => row.id), ['job-a', 'job-b', 'job-c', 'job-d', 'job-e']);
    // The two handed-off rows keep newest-first order among themselves (job-c updated 12-02, job-d 12-01).
    const heldRow = view.jobs.find((row) => row.id === 'job-c');
    assert.equal(heldRow.state, 'held');
    assert.equal(heldRow.mine, true);
    assert.equal(heldRow.hold, 'conflict', 'the held forwarded row carries its hold, as land status shows it');
    // Every other row keeps its current order: active jobs in queue order, the locally held one included.
    assert.deepEqual(view.jobs.map((row) => row.mine), [true, true, true, true, false]);
    assert.deepEqual(view.jobs.slice(0, 2).map((row) => row.id), ['job-a', 'job-b']);
    assert.equal(view.omitted.jobs, 0);
  });

  test('the row hold falls back to forwarded.remoteHold when the body carries no top-level hold', () => {
    const job = {
      id: 'job-c', branch: 'branch-c', state: 'held',
      // A body (or an older CTM) with no top-level `hold`: `land status` derives it from the raw record
      // (`bin/land.js` ~:1336 `job.hold === undefined ? queue.remoteHoldDetail(job) : job.hold`).
      forwarded: { integrator: 'integrator-1', integratorJobId: 'job-i', remoteHold: { reason: 'gate_failed', failing: ['x.test.js'] } },
      submittedBy: { session: 'session-1' },
      timestamps: { started: '2026-12-02T00:00:00.000Z' },
    };
    const view = projectLandingStatus({ jobs: [job], queue: { order: [] } }, { session: 'session-1' });
    assert.equal(view.jobs[0].hold, 'gate_failed');
  });

  test('a malformed row never throws: missing fields become null', () => {
    const body = {
      ok: true,
      repo: SAMPLE_REPO,
      queue: { depth: 1, order: ['broken'] },
      jobs: [null, 'not-an-object', { id: 'broken', state: 'queued', submittedBy: { session: 42 }, hold: { reason: 'conflict' }, timestamps: { queued: 'not-a-date' } }],
      forSession: {},
    };
    const view = projectLandingStatus(body, { session: CALLER_SESSION });

    assert.equal(view.jobs.length, 3);
    // The one well-formed (active, in queue order) row comes first; the two malformed ones follow.
    assert.equal(view.jobs[0].id, 'broken');
    assert.equal(view.jobs[0].submitter, null);
    assert.equal(view.jobs[0].updatedAt, null);
    assert.equal(view.jobs[0].hold, 'conflict');
    assert.deepEqual(view.jobs[1], { id: null, branch: null, state: null, reason: null, priority: null, position: null, submitter: null, updatedAt: null, verdict: null, hold: null, mine: false });
    assert.deepEqual(view.jobs[2], view.jobs[1]);
    assert.equal(view.mine, null);
  });

  test('the character ceiling drops trailing rows', () => {
    const body = {
      ok: true,
      repo: SAMPLE_REPO,
      queue: { depth: 20, order: [] },
      runner: null,
      radar: null,
      jobs: Array.from({ length: 20 }, (_, i) => jobRow({
        id: `big-${i}`,
        state: 'queued',
        branch: `example/${'x'.repeat(5000)}`,
        submittedBy: { session: 'other' },
      })),
      forSession: {},
    };
    const view = projectLandingStatus(body, { session: CALLER_SESSION });

    assert.ok(view.jobs.length < 20, 'rows should have been dropped');
    assert.ok(view.jobs.length > 0, 'at least one row should survive');
    assert.ok(JSON.stringify(view).length <= LANDING_STATUS_MAX_CHARS);
    assert.equal(view.omitted.jobs, 20 - view.jobs.length);
  });

  test('an oversized job record drops gate.files.cacheDecisions and attention.detail with truncatedFields', () => {
    const job = clone(SAMPLE_JOB);
    job.attention = { detail: 'y'.repeat(30000), id: 'att_1' };
    const body = { ok: true, repo: SAMPLE_REPO, jobs: [job], queue: { depth: 1, order: [] } };
    const result = projectLandingJob(body, SAMPLE_JOB.id);

    assert.equal(result.ok, true);
    assert.deepEqual(result.truncatedFields, ['gate.files.cacheDecisions', 'attention.detail']);
    assert.equal(result.job.gate.files.cacheDecisions, undefined);
    assert.equal(result.job.attention.detail, undefined);
    assert.equal(result.job.attention.id, 'att_1');
    assert.ok(JSON.stringify(result).length <= LANDING_STATUS_MAX_CHARS);
    assert.equal(job.gate.files.cacheDecisions !== undefined, true, 'input must not be mutated');
  });

  test('executeLandingConflicts output is unchanged and reads the RAW body', async () => {
    const body = sampleBody();
    body.radar = { max: 'L2', atLeastL2: 1, pairs: [{ left: 'a', right: 'b', reasons: ['x'] }], branches: [] };
    body.forSession[CALLER_SESSION].radar = { max: 'L2', with: [{ jobId: 'j9', paths: ['f.js'] }] };
    const calls = [];
    const ctmContextClient = { landingStatus: async (options) => { calls.push(options); return body; } };

    const out = await executeLandingConflicts(ctmContextClient, {}, { parentAgentSessionId: CALLER_SESSION });

    // Exactly the older shape: { repo, pairs, forSession } off the full body.
    assert.deepEqual(out, {
      repo: SAMPLE_REPO,
      pairs: body.radar.pairs,
      forSession: body.forSession[CALLER_SESSION].radar.with,
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].session, CALLER_SESSION);
  });

  test('executeLandingStatus routes: job -> one full record, otherwise the bounded view', async () => {
    const body = sampleBody();
    body.forSession[CALLER_SESSION].jobId = SAMPLE_JOB.id;
    body.jobs[0].submittedBy.session = CALLER_SESSION;
    const seen = [];
    const ctmContextClient = { landingStatus: async (options) => { seen.push(options); return body; } };

    const detail = await executeLandingStatus(ctmContextClient, { job: `  ${SAMPLE_JOB.id}  ` }, { parentAgentSessionId: CALLER_SESSION });
    assert.equal(detail.ok, true);
    assert.equal(detail.job.id, SAMPLE_JOB.id);
    assert.equal(detail.job.gate.intersection.outsideFailing.length, 20);

    const view = await executeLandingStatus(ctmContextClient, {}, { parentAgentSessionId: CALLER_SESSION });
    assert.equal(view.ok, true);
    assert.equal(view.mine.jobId, SAMPLE_JOB.id);
    assert.deepEqual(view.jobs.map((row) => row.id), [SAMPLE_JOB.id]);
    assert.equal(view.jobs[0].mine, true);
    assert.equal(view.jobs[0].submitter, '00000000');

    const missing = await executeLandingStatus(ctmContextClient, { job: 'nope' }, { parentAgentSessionId: CALLER_SESSION });
    assert.deepEqual(missing, { ok: false, error: 'job_not_found', job: 'nope', next: 'land inspect nope' });

    assert.equal(seen.length, 3, 'every path goes through exactly one CTM status read');
  });

  test('a structured CTM refusal is relayed verbatim, never projected into an empty ok:true view', async () => {
    const refusal = { ok: false, error: 'repo_unknown', message: 'no landing root for /x' };
    const ctmContextClient = { landingStatus: async () => refusal };
    assert.equal(await executeLandingStatus(ctmContextClient, {}, { parentAgentSessionId: CALLER_SESSION }), refusal);
    assert.equal(await executeLandingStatus(ctmContextClient, { job: SAMPLE_JOB.id }, {}), refusal);
  });

  test('fetchLandingStatusRaw stays the unchanged verbatim relay', async () => {
    const body = sampleBody();
    const ctmContextClient = { landingStatus: async () => body };
    const raw = await fetchLandingStatusRaw(ctmContextClient, { repo: '/x/repo/.git' }, {});
    assert.equal(raw, body);
  });
});

// An outside-CTM submitter (`ext:<harness>:<provider id>`) was cut to
// "ext:clau" by the 8-character slice. It now keeps the harness and 8 characters of its provider
// id; a CTM session id (a uuid) renders exactly as before.
describe('submitter short name', () => {
  const rowFor = (session) => projectLandingStatus({
    jobs: [{ id: 'j1', state: 'queued', submittedBy: { session }, timestamps: { queued: '2026-11-24T00:00:00.000Z' } }],
  }, { session: 'someone-else' }).jobs[0];

  test('an ext: claude submitter keeps its harness and 8 characters of its id', () => {
    assert.equal(rowFor('ext:claude:aaaaaaaa-0000-4000-8000-000000000000').submitter, 'ext:claude:aaaaaaaa');
  });

  test('an ext: codex submitter keeps its harness, and two ext sessions stay apart', () => {
    const a = rowFor('ext:codex:cccccccc-0000-4000-8000-000000000000').submitter;
    const b = rowFor('ext:claude:cccccccc-0000-4000-8000-000000000000').submitter;
    assert.equal(a, 'ext:codex:cccccccc');
    assert.notEqual(a, b);
  });

  test('a uuid submitter renders unchanged (first 8 characters)', () => {
    assert.equal(rowFor('dddddddd-0000-4000-8000-000000000000').submitter, 'dddddddd');
    assert.equal(rowFor('other-b').submitter, 'other-b');
  });
});
