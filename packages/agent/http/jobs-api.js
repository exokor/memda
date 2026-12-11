'use strict';

// Jobs API: the seven routes the redesigned Jobs
// view reads and writes. Shaped exactly like http/inbox-api.js — a
// `handleJobsApi(req, res, url, deps)` that returns `false` when the path is not
// its own, so api-memda.js can dispatch to it with one line.
//
// Shape rules, inherited from the inbox routes:
//   - every read goes through readBrain (the read pool) and every write through
//     writeBrain (the owner worker, gated by BRAIN_CALL_WHITELIST);
//   - `Promise.resolve(...)` around both, because readBrain/writeBrain return a
//     promise over the wire and a plain value under the in-process test seam;
//   - a `{error, message}` body with the status the caller can act on:
//     `invalid_job` is a 400 from createJob/updateJob (the store's own
//     validation), a missing row is a 404 `not_found`.
//
// POST /jobs/:id/run is the one route that must NOT execute on the HTTP thread:
// it starts the run in the runtime worker (the `jobs.runNow` op, the same
// admission path `POST /tasks/:id/run-now` uses) and answers 202 with the run
// id. When the resource governor refuses admission the run is deferred, which is
// a 200 with `deferred: true`, exactly like lib/task-run-now.js.
const { jsonResponse, readBody } = require('./api-utils');

const JOB_ROUTE = /^\/api\/memda\/jobs\/([\w-]+)$/;
const JOB_RUNS_ROUTE = /^\/api\/memda\/jobs\/([\w-]+)\/runs$/;
const JOB_RUN_ARTIFACT_ROUTE = /^\/api\/memda\/jobs\/([\w-]+)\/runs\/([\w-]+)\/artifact$/;
const JOB_RUN_NOW_ROUTE = /^\/api\/memda\/jobs\/([\w-]+)\/run$/;

function errorStatus(error) {
  if (!error) return 500;
  if (error.code === 'invalid_job' || error.code === 'invalid_run') return 400;
  if (error.code === 'not_found') return 404;
  return 500;
}

function errorBody(error) {
  const error_ = (error && error.code) || 'internal_error';
  return { error: error_, message: String((error && error.message) || error || 'unknown error') };
}

/** The real starter: lib/runtime-worker-pool, reached lazily so this module has
 * no boot-time dependency on the worker pool (tests inject their own). */
function defaultRuntimeWorker(op, payload, options) {
  return require('../lib/runtime-worker-pool').startRuntimeWorker(op, payload, options);
}

/**
 * Start one run in the runtime worker. Mirrors lib/task-run-now.js: a 202 with
 * the run id, or a 200 `deferred` when the resource governor refuses admission.
 * Anything else (a job id that no longer exists, a pool that is disabled)
 * propagates — the caller answers 404/500.
 */
function startRunNow(jobId, runId, runtimeWorker) {
  const starter = runtimeWorker || defaultRuntimeWorker;
  let admitted;
  try {
    admitted = starter('jobs.runNow', { jobId, runId }, { heavy: true, criticality: 'interactive', timeoutMs: 0 });
  } catch (error) {
    if (error && error.code === 'MEMDA_RESOURCE_DEFERRED') {
      return {
        status: 200,
        deferred: true,
        body: {
          started: false,
          deferred: true,
          run_id: runId,
          reason: String(error.reason || 'resource-deferred'),
          retry_after_ms: Math.max(1, Number(error.retryAfterMs) || 1000),
        },
        completion: null,
      };
    }
    throw error;
  }
  return {
    status: 202,
    deferred: false,
    body: { started: true, run_id: runId },
    completion: admitted ? admitted.completion : null,
  };
}

function handleJobsApi(req, res, url, deps) {
  const { readBrain, writeBrain, runtimeWorker } = deps || {};
  const p = url.pathname;
  const m = req.method;
  if (p !== '/api/memda/jobs' && !p.startsWith('/api/memda/jobs/')) return false;

  // GET /api/memda/jobs?include_disabled=1 — every job with its last_run summary.
  if (p === '/api/memda/jobs' && m === 'GET') {
    const includeDisabled = url.searchParams.get('include_disabled') !== '0';
    Promise.resolve(readBrain('listJobs', [{ includeDisabled }]))
      .then((jobs) => jsonResponse(res, { jobs: jobs || [] }))
      .catch((error) => jsonResponse(res, errorBody(error), errorStatus(error)));
    return true;
  }

  // POST /api/memda/jobs — job spec in, job out (createJob validation).
  if (p === '/api/memda/jobs' && m === 'POST') {
    readBody(req).then((spec) => Promise.resolve(writeBrain('createJob', [spec || {}]))
      .then((job) => jsonResponse(res, job))
      .catch((error) => jsonResponse(res, errorBody(error), errorStatus(error))))
      .catch((error) => jsonResponse(res, errorBody(error), 400));
    return true;
  }

  // POST /api/memda/jobs/:id/run — 202 while running (never on the HTTP thread).
  const runNow = p.match(JOB_RUN_NOW_ROUTE);
  if (runNow && m === 'POST') {
    const jobId = runNow[1];
    Promise.resolve(readBrain('getJob', [jobId])).then((job) => {
      if (!job) return jsonResponse(res, { error: 'not_found', message: `job not found: ${jobId}` }, 404);
      // The row is written first so the 202 can carry a real run id and the
      // client can poll it. A refused admission can never execute, so it is
      // closed here as `skipped`/`deferred` — a terminal status that never
      // advances the job's failure streak (see brain/job-store.finishRun). If it
      // were left `running` the row would only ever be resolved by the next
      // daemon start.
      return Promise.resolve(writeBrain('startRun', [jobId, { trigger: 'run_now' }])).then((run) => {
        if (!run || !run.id) return jsonResponse(res, { error: 'not_found', message: `job not found: ${jobId}` }, 404);
        let started;
        try {
          started = startRunNow(jobId, run.id, runtimeWorker);
        } catch (error) {
          if (error && error.code === 'MEMDA_RUNTIME_WORKER_UNSUPPORTED_OP') {
            return jsonResponse(res, errorBody(error), 500);
          }
          if (error && error.code === 'not_found') {
            return jsonResponse(res, { error: 'not_found', message: error.message }, 404);
          }
          throw error;
        }
        if (started.deferred) {
          // Best-effort? No: the answer must not claim a run the row still calls
          // `running`, so a failed close is reported to the caller instead.
          return Promise.resolve(writeBrain('finishRun', [run.id, { status: 'skipped', errorClass: 'deferred' }]))
            .then(() => jsonResponse(res, started.body, started.status))
            .catch((error) => jsonResponse(res, errorBody(error), errorStatus(error)));
        }
        // A failed run is reported to the caller and on the run row; the HTTP
        // response has already been sent, so this is the only place it surfaces.
        if (started.completion && typeof started.completion.catch === 'function') {
          started.completion.catch((error) => {
            console.warn(`[jobs-api] run-now failed for ${jobId}: ${error && error.message}`); // REPORT: the run row carries the failure; the HTTP 202 has already been sent
          });
        }
        return jsonResponse(res, started.body, started.status);
      });
    }).catch((error) => jsonResponse(res, errorBody(error), errorStatus(error)));
    return true;
  }

  // GET /api/memda/jobs/:id/runs?limit=20
  const runs = p.match(JOB_RUNS_ROUTE);
  if (runs && m === 'GET') {
    const rawLimit = url.searchParams.get('limit');
    const opts = rawLimit == null || rawLimit === '' ? {} : { limit: Number(rawLimit) };
    Promise.resolve(readBrain('listJobRuns', [runs[1], opts]))
      .then((rows) => jsonResponse(res, { runs: rows || [] }))
      .catch((error) => jsonResponse(res, errorBody(error), errorStatus(error)));
    return true;
  }

  // GET /api/memda/jobs/:id/runs/:rid/artifact — {text}, 404 once pruned.
  const artifact = p.match(JOB_RUN_ARTIFACT_ROUTE);
  if (artifact && m === 'GET') {
    const [, jobId, runId] = artifact;
    Promise.resolve(readBrain('getJobRun', [runId])).then((run) => {
      // The run must belong to the job in the path: a run id is not a capability.
      if (!run || run.job_id !== jobId || !run.artifact_path) {
        return jsonResponse(res, { error: 'not_found', message: `no artifact for run ${runId}` }, 404);
      }
      let text = null;
      try {
        text = require('../lib/run-artifacts').readRunArtifact(run.artifact_path);
      } catch (error) {
        // readRunArtifact refuses a path outside the artifacts root — that is a
        // not_found from the client's point of view, and a real finding in the log.
        console.warn(`[jobs-api] artifact read refused for ${runId}: ${error && error.message}`); // REPORT: the response is a 404 either way; the refusal itself would otherwise be invisible
        return jsonResponse(res, { error: 'not_found', message: `no artifact for run ${runId}` }, 404);
      }
      if (text == null) return jsonResponse(res, { error: 'not_found', message: `no artifact for run ${runId}` }, 404);
      return jsonResponse(res, { text });
    }).catch((error) => jsonResponse(res, errorBody(error), errorStatus(error)));
    return true;
  }

  // PATCH /api/memda/jobs/:id — enabled, name, prompt, trigger_spec, delivery,
  // requires_connection, timeout_ms. Re-enabling clears the failure state (the
  // store does that; this route only validates that the row exists).
  const patch = p.match(JOB_ROUTE);
  if (patch && m === 'PATCH') {
    readBody(req).then((body) => Promise.resolve(writeBrain('updateJob', [patch[1], body || {}]))
      .then((job) => (job ? jsonResponse(res, job) : jsonResponse(res, { error: 'not_found', message: `job not found: ${patch[1]}` }, 404)))
      .catch((error) => jsonResponse(res, errorBody(error), errorStatus(error))))
      .catch((error) => jsonResponse(res, errorBody(error), 400));
    return true;
  }

  // DELETE /api/memda/jobs/:id → {deleted}
  if (patch && m === 'DELETE') {
    Promise.resolve(writeBrain('deleteJob', [patch[1]]))
      .then((deleted) => jsonResponse(res, { deleted: deleted === true }))
      .catch((error) => jsonResponse(res, errorBody(error), errorStatus(error)));
    return true;
  }

  // GET /api/memda/jobs/:id
  if (patch && m === 'GET') {
    Promise.resolve(readBrain('getJob', [patch[1]]))
      .then((job) => (job ? jsonResponse(res, job) : jsonResponse(res, { error: 'not_found', message: `job not found: ${patch[1]}` }, 404)))
      .catch((error) => jsonResponse(res, errorBody(error), errorStatus(error)));
    return true;
  }

  return false;
}

module.exports = { handleJobsApi, startRunNow };
