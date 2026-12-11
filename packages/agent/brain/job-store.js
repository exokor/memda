'use strict';

// Job store — the only writer of `jobs` / `job_runs`.
//
// Replaces the two scheduler engines (`loops/tasks.js runDueTasks` over the
// `tasks`/`task_runs` pair and `skills/skill-planner.js runDueSkills` over
// `skills`/`skill_executions`) with ONE record: a job is a named unit of
// owner-visible scheduled work (`action_kind` decides what runs), and every
// dispatch writes exactly one `job_runs` row.
//
// Raw `FROM jobs` / `FROM job_runs` SQL stays in this storage layer, exactly like
// brain/inbox-store.js and brain/knowledge-stats.js.
//
// Load-order note: this module is required by brain.js at module scope, which is
// BEFORE brain.js assigns its own `module.exports` (brain.js:5345). Anything it
// requires at top level therefore must not transitively require brain.js — which
// is exactly why the execution-timeout constants and the prompt builder live in
// the require-free leaf `../jobs/job-defaults` instead of in jobs/job-runner.js.
// That lazy require was the brain.js → migrations → job-store →
// job-runner → … → brain.js cycle.

const crypto = require('node:crypto');
const { nextRunAtMsFor, DEFAULT_CONSECUTIVE_FAILURE_CAP } = require('../jobs/job-dispatch-decision');
const { normalizeSkillSchedule } = require('../skills/skill-schedule');
const {
  buildJobPrompt, DEFAULT_JOB_TIMEOUT_MS, MAX_JOB_TIMEOUT_MS, MIN_JOB_TIMEOUT_MS,
} = require('../jobs/job-defaults');

const ACTION_KINDS = Object.freeze(['prompt', 'skill', 'builtin']);
const TRIGGER_KIND_VALUES = Object.freeze(['once', 'interval', 'calendar']);
const DELIVERIES = Object.freeze(['inbox', 'thread', 'silent']);
const SOURCES = Object.freeze(['user', 'system', 'migrated']);
const RUN_STATUSES = Object.freeze(['running', 'succeeded', 'failed', 'timed_out', 'lost', 'skipped']);
const RUN_TRIGGERS = Object.freeze(['schedule', 'run_now', 'catch_up', 'probe']);
const TERMINAL_STATUSES = Object.freeze(['succeeded', 'failed', 'timed_out', 'lost', 'skipped']);
const FAILED_STATUSES = Object.freeze(['failed', 'timed_out']);

const NAME_MAX = 200;
// result_text is the DELIVERED text (same admission class as chat_messages.content).
const RESULT_TEXT_MAX = 16000;
const DEFAULT_RUN_KEEP = 200;
const DEFAULT_RUN_LIST_LIMIT = 20;
const RUN_LIST_LIMIT_MAX = 200;

// Internal maintenance jobs that already run as their own scheduler job in
// agent.js. They are NOT user jobs, so migrateLegacyScheduledWork leaves their
// `skills` row alone: `model-facts-sync` is driven by the model-facts refresh
// job registered in agent.js, which the redesign keeps as a system scheduler job
// (Internal maintenance stays a scheduler job and appears only in System).
const INTERNAL_SCHEDULED_SKILLS = Object.freeze(['model-facts-sync']);

// Slack inbound is replaced by the slack.inbound builtin, not by a job
// migrated from the two legacy Slack tasks.
const SLACK_BACKED_SKILLS = Object.freeze(['slack-mentions', 'slack-sync', 'fetch-slack-messages']);
const SLACK_TITLE_PREFIX = 'Slack:%';

const SQLITE_UTC_RE = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/;

function invalidJob(message) {
  const error = new Error(message);
  error.code = 'invalid_job';
  return error;
}

function invalidRun(message) {
  const error = new Error(message);
  error.code = 'invalid_run';
  return error;
}

function newId(prefix) {
  return prefix + crypto.randomBytes(8).toString('hex');
}

function truncate(value, max) {
  const text = String(value == null ? '' : value);
  if (text.length <= max) return text;
  return text.slice(0, max - 1) + '…';
}

function parseJsonText(json, fallback) {
  if (typeof json !== 'string' || json === '') return fallback;
  try {
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch (_error) {
    // expected: a config_json written by an older/external writer may be
    // malformed; the row is still usable, so the config degrades to the default.
    return fallback;
  }
}

function hasTable(d, name) {
  try {
    return Boolean(d.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1").get(name));
  } catch (_error) {
    // expected: a partial/hand-built fixture may have no sqlite_master access.
    return false;
  }
}

/**
 * Normalize a legacy text timestamp to an ISO instant. `tasks.*` columns are
 * `datetime('now')` strings (UTC, no zone designator); ECMAScript reads those as
 * LOCAL time, so they are normalized explicitly. Returns null when unparseable.
 */
function toIsoInstant(value) {
  if (value == null) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? new Date(value).toISOString() : null;
  const text = String(value).trim();
  if (text === '') return null;
  const m = SQLITE_UTC_RE.exec(text);
  const ms = m ? Date.parse(`${m[1]}T${m[2]}Z`) : Date.parse(text);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function rowToJob(row, lastRun) {
  if (!row) return null;
  const job = {
    id: row.id,
    name: row.name,
    action_kind: row.action_kind,
    action_ref: row.action_ref,
    prompt: row.prompt,
    config: parseJsonText(row.config_json, {}),
    trigger_kind: row.trigger_kind,
    trigger_spec: row.trigger_spec,
    delivery: row.delivery,
    thread_id: row.thread_id,
    // The job's OWN declaration of where its input lives ('home' | 'host'), or null
    // for a legacy row the action_kind inference still owns. Read-only here: the declaration is
    // written by whoever declares the work (a job seed), so no write path in this store needs to
    // re-state it. Absent on a fixture whose `jobs` table predates the column — `undefined` and
    // null both mean "not declared", which is exactly the legacy behaviour.
    placement: row.placement == null ? null : String(row.placement),
    enabled: row.enabled ? 1 : 0,
    paused_reason: row.paused_reason,
    paused_at_ms: row.paused_at_ms,
    requires_connection: row.requires_connection,
    next_run_at_ms: row.next_run_at_ms,
    last_run_at_ms: row.last_run_at_ms,
    last_ok_at_ms: row.last_ok_at_ms,
    consecutive_failures: row.consecutive_failures,
    probe_attempts: row.probe_attempts,
    last_probe_at_ms: row.last_probe_at_ms,
    timeout_ms: row.timeout_ms,
    source: row.source,
    legacy_ref: row.legacy_ref,
    created_at_ms: row.created_at_ms,
    updated_at_ms: row.updated_at_ms,
  };
  if (lastRun !== undefined) job.last_run = lastRun;
  return job;
}

function rowToRun(row) {
  if (!row) return null;
  return {
    id: row.id,
    job_id: row.job_id,
    status: row.status,
    trigger: row.trigger,
    started_at_ms: row.started_at_ms,
    finished_at_ms: row.finished_at_ms,
    duration_ms: row.duration_ms,
    error_class: row.error_class,
    artifact_path: row.artifact_path,
    result_text: row.result_text,
    inbox_item_id: row.inbox_item_id,
  };
}

function clampRunLimit(limit) {
  const n = Number(limit);
  if (!Number.isFinite(n)) return DEFAULT_RUN_LIST_LIMIT;
  return Math.min(RUN_LIST_LIMIT_MAX, Math.max(1, Math.trunc(n)));
}

/**
 * Validate a job spec and return the row-shaped values it implies. Shared by
 * createJob and updateJob so a PATCH can never produce a row a POST could not.
 * Every refusal is an `invalid_job`.
 */
function normalizeJobSpec(spec = {}, { timeZone, now } = {}) {
  const name = spec.name;
  if (!nonEmptyString(name)) throw invalidJob('name must be a non-empty string');

  const actionKind = spec.action_kind == null ? 'prompt' : spec.action_kind;
  if (!ACTION_KINDS.includes(actionKind)) {
    throw invalidJob(`action_kind must be one of ${ACTION_KINDS.join(', ')} (got ${JSON.stringify(actionKind)})`);
  }
  const actionRef = spec.action_ref == null ? null : String(spec.action_ref);
  if (actionKind === 'prompt') {
    if (!nonEmptyString(spec.prompt)) throw invalidJob('prompt is required when action_kind is "prompt"');
  } else if (!nonEmptyString(actionRef)) {
    throw invalidJob(`action_ref is required when action_kind is "${actionKind}"`);
  }

  const triggerKind = spec.trigger_kind;
  if (!TRIGGER_KIND_VALUES.includes(triggerKind)) {
    throw invalidJob(`trigger_kind must be one of ${TRIGGER_KIND_VALUES.join(', ')} (got ${JSON.stringify(triggerKind)})`);
  }
  const triggerSpec = spec.trigger_spec == null ? '' : String(spec.trigger_spec);
  if (triggerKind === 'once' && !Number.isFinite(nextRunAtMsFor({ trigger_kind: 'once', trigger_spec: triggerSpec }, { now }))) {
    throw invalidJob(`trigger_spec must be an ISO instant for a "once" job (got ${JSON.stringify(triggerSpec)})`);
  }
  if (triggerKind !== 'once') {
    if (triggerSpec.trim() === '') throw invalidJob('trigger_spec must not be empty');
    const parsed = normalizeSkillSchedule({ schedule: triggerSpec }, { timeZone });
    if (parsed.kind === 'invalid') throw invalidJob(`trigger_spec is not a valid schedule: ${parsed.reason}`);
    if (triggerKind === 'interval' && parsed.kind !== 'interval') {
      throw invalidJob('trigger_spec parses to a calendar expression but trigger_kind is "interval"');
    }
    if (triggerKind === 'calendar' && parsed.kind !== 'calendar') {
      throw invalidJob('trigger_spec parses to an interval but trigger_kind is "calendar"');
    }
  }

  const delivery = spec.delivery == null ? 'inbox' : spec.delivery;
  if (!DELIVERIES.includes(delivery)) {
    throw invalidJob(`delivery must be one of ${DELIVERIES.join(', ')} (got ${JSON.stringify(delivery)})`);
  }
  const source = spec.source == null ? 'user' : spec.source;
  if (!SOURCES.includes(source)) {
    throw invalidJob(`source must be one of ${SOURCES.join(', ')} (got ${JSON.stringify(source)})`);
  }
  const requiresConnection = spec.requires_connection == null ? null : String(spec.requires_connection);
  if (requiresConnection != null && requiresConnection.trim() === '') {
    throw invalidJob('requires_connection must be a non-empty string or null');
  }

  const rawTimeout = Number(spec.timeout_ms);
  const timeoutMs = Number.isFinite(rawTimeout)
    ? Math.min(MAX_JOB_TIMEOUT_MS, Math.max(MIN_JOB_TIMEOUT_MS, Math.trunc(rawTimeout)))
    : DEFAULT_JOB_TIMEOUT_MS;

  return {
    name: truncate(name, NAME_MAX),
    action_kind: actionKind,
    action_ref: actionKind === 'prompt' ? null : actionRef,
    prompt: actionKind === 'prompt' ? String(spec.prompt) : null,
    config_json: JSON.stringify(spec.config && typeof spec.config === 'object' ? spec.config : {}),
    trigger_kind: triggerKind,
    trigger_spec: triggerSpec,
    delivery,
    thread_id: spec.thread_id == null ? null : String(spec.thread_id),
    enabled: spec.enabled === 0 || spec.enabled === false ? 0 : 1,
    paused_reason: spec.paused_reason == null ? null : String(spec.paused_reason),
    paused_at_ms: Number.isFinite(Number(spec.paused_at_ms)) ? Number(spec.paused_at_ms) : null,
    requires_connection: requiresConnection,
    timeout_ms: timeoutMs,
    source,
  };
}

// Name matters: tests/brain-module-deps-closure.test.js only recognises factory
// deps when the factory matches /function create\w+Module({...})/ — the
// convention every brain/ module follows (createInboxStoreModule, ...).
function createJobStoreModule({ getDb }) {
  const selectJob = () => getDb().prepare('SELECT * FROM jobs WHERE id = ?');
  const selectRun = () => getDb().prepare('SELECT * FROM job_runs WHERE id = ?');

  const lastRunForJob = (d, jobId) => rowToRun(
    d.prepare('SELECT * FROM job_runs WHERE job_id = ? ORDER BY started_at_ms DESC, id DESC LIMIT 1').get(jobId)
  );

  function getJob(id) {
    return rowToJob(selectJob().get(id));
  }

  function getJobRun(runId) {
    return rowToRun(selectRun().get(runId));
  }

  function createJob(spec = {}, { now = Date.now, timeZone } = {}) {
    const at = typeof now === 'function' ? now() : now;
    const fields = normalizeJobSpec(spec, { timeZone, now: at });
    const row = {
      id: newId('job_'),
      ...fields,
      next_run_at_ms: nextRunAtMsFor(
        { trigger_kind: fields.trigger_kind, trigger_spec: fields.trigger_spec },
        { now: at, timeZone },
      ),
      last_run_at_ms: null,
      last_ok_at_ms: null,
      consecutive_failures: 0,
      probe_attempts: 0,
      last_probe_at_ms: null,
      legacy_ref: spec.legacy_ref == null ? null : String(spec.legacy_ref),
      created_at_ms: at,
      updated_at_ms: at,
    };
    getDb().prepare(`
      INSERT INTO jobs
        (id, name, action_kind, action_ref, prompt, config_json, trigger_kind, trigger_spec,
         delivery, thread_id, enabled, paused_reason, paused_at_ms, requires_connection,
         next_run_at_ms, last_run_at_ms, last_ok_at_ms, consecutive_failures, probe_attempts,
         last_probe_at_ms, timeout_ms, source, legacy_ref, created_at_ms, updated_at_ms)
      VALUES
        (@id, @name, @action_kind, @action_ref, @prompt, @config_json, @trigger_kind, @trigger_spec,
         @delivery, @thread_id, @enabled, @paused_reason, @paused_at_ms, @requires_connection,
         @next_run_at_ms, @last_run_at_ms, @last_ok_at_ms, @consecutive_failures, @probe_attempts,
         @last_probe_at_ms, @timeout_ms, @source, @legacy_ref, @created_at_ms, @updated_at_ms)
    `).run(row);
    return getJob(row.id);
  }

  function updateJob(id, patch = {}, { now = Date.now, timeZone } = {}) {
    const d = getDb();
    const existing = d.prepare('SELECT * FROM jobs WHERE id = ?').get(id);
    if (!existing) return null;
    const at = typeof now === 'function' ? now() : now;

    // A patch addresses the CURRENT row's fields, so only the keys present are
    // changed — the merged candidate then goes through the same validation a
    // create would. `existing` is already a valid row, so the only way this
    // throws is when the patch itself is bad.
    const current = rowToJob(existing);
    const candidate = { ...current, ...patch };
    if (patch.config !== undefined) candidate.config = patch.config;
    if (patch.enabled !== undefined) {
      candidate.enabled = patch.enabled === 0 || patch.enabled === false ? 0 : 1;
      if (candidate.enabled) {
        // Re-enabling clears the failure state: a job the operator just
        // re-enabled must not immediately re-enter the auto-pause probe cycle
        // with a stale attempt count.
        candidate.paused_reason = null;
        candidate.paused_at_ms = null;
        candidate.consecutive_failures = 0;
        candidate.probe_attempts = 0;
        candidate.last_probe_at_ms = null;
      } else {
        candidate.paused_reason = patch.paused_reason == null ? 'user' : String(patch.paused_reason);
        candidate.paused_at_ms = Number.isFinite(Number(patch.paused_at_ms)) ? Number(patch.paused_at_ms) : at;
      }
    }
    const fields = normalizeJobSpec(candidate, { timeZone, now: at });

    const keys = Object.keys(patch);
    const triggerChanged = keys.includes('trigger_kind') || keys.includes('trigger_spec') || keys.includes('config');
    let nextRunAtMs = existing.next_run_at_ms;
    if (triggerChanged) {
      nextRunAtMs = nextRunAtMsFor(
        { trigger_kind: fields.trigger_kind, trigger_spec: fields.trigger_spec },
        { now: at, timeZone },
      );
    } else if (fields.enabled && nextRunAtMs == null) {
      nextRunAtMs = nextRunAtMsFor(
        { trigger_kind: fields.trigger_kind, trigger_spec: fields.trigger_spec },
        { now: at, timeZone },
      );
    }

    d.prepare(`
      UPDATE jobs
         SET name = @name,
             action_kind = @action_kind,
             action_ref = @action_ref,
             prompt = @prompt,
             config_json = @config_json,
             trigger_kind = @trigger_kind,
             trigger_spec = @trigger_spec,
             delivery = @delivery,
             thread_id = @thread_id,
             enabled = @enabled,
             paused_reason = @paused_reason,
             paused_at_ms = @paused_at_ms,
             requires_connection = @requires_connection,
             next_run_at_ms = @next_run_at_ms,
             consecutive_failures = @consecutive_failures,
             probe_attempts = @probe_attempts,
             last_probe_at_ms = @last_probe_at_ms,
             timeout_ms = @timeout_ms,
             updated_at_ms = @updated_at_ms
       WHERE id = @id
    `).run({
      ...fields,
      id,
      next_run_at_ms: nextRunAtMs,
      consecutive_failures: candidate.consecutive_failures || 0,
      probe_attempts: candidate.probe_attempts || 0,
      last_probe_at_ms: candidate.last_probe_at_ms == null ? null : Number(candidate.last_probe_at_ms),
      updated_at_ms: at,
    });
    return getJob(id);
  }

  function deleteJob(id) {
    const d = getDb();
    // A system job (e.g. the `system-slack-inbound`) is re-seeded on every
    // boot by schema-ensures, so a delete would silently come back. Its off
    // switch is `enabled=0`, which the INSERT OR IGNORE seed preserves.
    const row = d.prepare('SELECT source FROM jobs WHERE id = ?').get(id);
    if (row && row.source === 'system') {
      throw invalidJob(`job ${id} is a system job; disable it instead of deleting it`);
    }
    const result = d.prepare('DELETE FROM jobs WHERE id = ?').run(id);
    if (result.changes === 0) return false;
    // Explicit even though job_runs declares ON DELETE CASCADE: the pragma is
    // per-connection, so a connection with foreign_keys=OFF would otherwise
    // strand run rows and their artifacts.
    d.prepare('DELETE FROM job_runs WHERE job_id = ?').run(id);
    return true;
  }

  function listJobs({ includeDisabled = true } = {}) {
    const d = getDb();
    const rows = includeDisabled
      ? d.prepare('SELECT * FROM jobs ORDER BY created_at_ms DESC, id DESC').all()
      : d.prepare('SELECT * FROM jobs WHERE enabled = 1 ORDER BY created_at_ms DESC, id DESC').all();
    return rows.map((row) => rowToJob(row, lastRunForJob(d, row.id)));
  }

  function listJobRuns(jobId, { limit = DEFAULT_RUN_LIST_LIMIT } = {}) {
    return getDb().prepare(
      'SELECT * FROM job_runs WHERE job_id = ? ORDER BY started_at_ms DESC, id DESC LIMIT ?'
    ).all(jobId, clampRunLimit(limit)).map(rowToRun);
  }

  function startRun(jobId, { trigger = 'schedule', now = Date.now } = {}) {
    const d = getDb();
    if (!RUN_TRIGGERS.includes(trigger)) {
      throw invalidRun(`trigger must be one of ${RUN_TRIGGERS.join(', ')} (got ${JSON.stringify(trigger)})`);
    }
    const job = d.prepare('SELECT id FROM jobs WHERE id = ?').get(jobId);
    if (!job) throw invalidRun(`job not found: ${jobId}`);
    const row = {
      id: newId('run_'),
      job_id: jobId,
      status: 'running',
      trigger,
      started_at_ms: typeof now === 'function' ? now() : now,
    };
    d.prepare(`
      INSERT INTO job_runs (id, job_id, status, trigger, started_at_ms)
      VALUES (@id, @job_id, @status, @trigger, @started_at_ms)
    `).run(row);
    return getJobRun(row.id);
  }

  /**
   * Finalize a run and fold its outcome into the job row.
   *
   * Job-level effects:
   *   - last_run_at_ms always; last_ok_at_ms + reset streak on success;
   *   - consecutive_failures +1 on failed/timed_out, and the auto-pause
   *     transition (enabled=0, paused_reason='auto_disabled', paused_at_ms) the
   *     moment the streak reaches the cap. A PROBE run never advances the streak:
   *     the job is already paused, and a failed probe must not extend it;
   *     probe_attempts/last_probe_at_ms advance instead;
   *   - a successful run closes the breaker (re-enable + full reset);
   *   - next_run_at_ms is recomputed from `now` — missed occurrences are never
   *     replayed, so one run covers any number of missed slots;
   *   - a `once` job is switched off after its run — but NOT after a `skipped`
   *     run (a skip did no work), which leaves enabled/next_run_at_ms as they were
   *     (a connection-gated skip must not consume it).
   *
   * `{status, ...}` → `{run, job}`.
   */
  function finishRun(runId, {
    status, errorClass = null, artifactPath = null, resultText = null, inboxItemId = null, now = Date.now,
  } = {}) {
    const d = getDb();
    if (!TERMINAL_STATUSES.includes(status)) {
      throw invalidRun(`status must be one of ${TERMINAL_STATUSES.join(', ')} (got ${JSON.stringify(status)})`);
    }
    const run = d.prepare('SELECT * FROM job_runs WHERE id = ?').get(runId);
    if (!run) throw invalidRun(`run not found: ${runId}`);
    const at = typeof now === 'function' ? now() : now;
    const failed = FAILED_STATUSES.includes(status);

    d.prepare(`
      UPDATE job_runs
         SET status = @status,
             finished_at_ms = @finished_at_ms,
             duration_ms = @duration_ms,
             error_class = @error_class,
             artifact_path = @artifact_path,
             result_text = @result_text,
             inbox_item_id = @inbox_item_id
       WHERE id = @id
    `).run({
      id: runId,
      status,
      finished_at_ms: at,
      duration_ms: Math.max(0, at - (Number(run.started_at_ms) || at)),
      error_class: errorClass == null ? null : String(errorClass),
      artifact_path: artifactPath == null ? null : String(artifactPath),
      result_text: resultText == null ? null : truncate(resultText, RESULT_TEXT_MAX),
      inbox_item_id: inboxItemId == null ? null : String(inboxItemId),
    });

    const jobRow = d.prepare('SELECT * FROM jobs WHERE id = ?').get(run.job_id);
    if (!jobRow) return { run: getJobRun(runId), job: null };

    let failures = Math.max(0, Number(jobRow.consecutive_failures) || 0);
    let probeAttempts = Math.max(0, Number(jobRow.probe_attempts) || 0);
    let lastProbeAt = jobRow.last_probe_at_ms;
    let enabled = jobRow.enabled ? 1 : 0;
    let pausedReason = jobRow.paused_reason;
    let pausedAt = jobRow.paused_at_ms;
    let lastOkAt = jobRow.last_ok_at_ms;

    if (status === 'succeeded') {
      failures = 0;
      lastOkAt = at;
      if (pausedReason === 'auto_disabled') {
        // The half-open probe found the fault cleared: close the breaker.
        enabled = 1;
        pausedReason = null;
        pausedAt = null;
        probeAttempts = 0;
        lastProbeAt = null;
      }
    } else if (failed) {
      if (run.trigger === 'probe') {
        probeAttempts += 1;
        lastProbeAt = at;
      } else {
        failures += 1;
        if (failures >= DEFAULT_CONSECUTIVE_FAILURE_CAP && pausedReason !== 'auto_disabled') {
          enabled = 0;
          pausedReason = 'auto_disabled';
          pausedAt = at;
        }
      }
    }

    let nextRunAtMs;
    if (jobRow.trigger_kind === 'once') {
      // Only a run that actually EXECUTED consumes a `once`
      // job. A `skipped` run (a placement skip, or a connection-gated skip) did no
      // work, so it must leave the job exactly as it was — otherwise a once job
      // whose connection was briefly disabled would be silently switched off and
      // never run once the connection heals.
      if (status === 'skipped') {
        nextRunAtMs = jobRow.next_run_at_ms;
      } else {
        enabled = 0;
        nextRunAtMs = null;
      }
    } else {
      nextRunAtMs = nextRunAtMsFor(
        { trigger_kind: jobRow.trigger_kind, trigger_spec: jobRow.trigger_spec },
        { now: at },
      );
    }

    d.prepare(`
      UPDATE jobs
         SET enabled = @enabled,
             paused_reason = @paused_reason,
             paused_at_ms = @paused_at_ms,
             last_run_at_ms = @last_run_at_ms,
             last_ok_at_ms = @last_ok_at_ms,
             consecutive_failures = @consecutive_failures,
             probe_attempts = @probe_attempts,
             last_probe_at_ms = @last_probe_at_ms,
             next_run_at_ms = @next_run_at_ms,
             updated_at_ms = @updated_at_ms
       WHERE id = @id
    `).run({
      id: jobRow.id,
      enabled,
      paused_reason: pausedReason,
      paused_at_ms: pausedAt,
      last_run_at_ms: at,
      last_ok_at_ms: lastOkAt,
      consecutive_failures: failures,
      probe_attempts: probeAttempts,
      last_probe_at_ms: lastProbeAt,
      next_run_at_ms: nextRunAtMs,
      updated_at_ms: at,
    });

    return { run: getJobRun(runId), job: getJob(jobRow.id) };
  }

  /**
   * A run left `running` by a crash becomes `lost` at daemon start. The
   * job's failure streak is deliberately NOT advanced: the daemon was down, the
   * work never ran, and counting it as a failure would auto-pause a healthy job
   * over a restart. Returns the number of rows reaped.
   */
  function markLostRuns({ now = Date.now } = {}) {
    const at = typeof now === 'function' ? now() : now;
    const d = getDb();
    const stale = d.prepare('SELECT id, started_at_ms FROM job_runs WHERE status = ?').all('running');
    if (stale.length === 0) return 0;
    const update = d.prepare(
      'UPDATE job_runs SET status = ?, finished_at_ms = ?, duration_ms = ? WHERE id = ?'
    );
    for (const row of stale) {
      update.run('lost', at, Math.max(0, at - (Number(row.started_at_ms) || at)), row.id);
    }
    return stale.length;
  }

  /**
   * Retention: keep the newest `keep` runs per job. Returns the number of
   * deleted rows; callers then prune the matching artifact files with
   * `listSurvivingRunIds()`.
   */
  function pruneRuns({ keep = DEFAULT_RUN_KEEP } = {}) {
    const d = getDb();
    const size = Math.max(1, Math.trunc(Number(keep) || DEFAULT_RUN_KEEP));
    const result = d.prepare(`
      DELETE FROM job_runs
       WHERE id IN (
         SELECT id FROM (
           SELECT id, ROW_NUMBER() OVER (
             PARTITION BY job_id ORDER BY started_at_ms DESC, id DESC
           ) AS rn
             FROM job_runs
         ) WHERE rn > ?
       )
    `).run(size);
    return result.changes;
  }

  /**
   * The run ids retention keeps — the `keepIds` argument pruneRunArtifacts
   * needs. Separate from pruneRuns so that call stays a number.
   */
  function listSurvivingRunIds({ keep = DEFAULT_RUN_KEEP } = {}) {
    const size = Math.max(1, Math.trunc(Number(keep) || DEFAULT_RUN_KEEP));
    return getDb().prepare(`
      SELECT id FROM (
        SELECT id, ROW_NUMBER() OVER (
          PARTITION BY job_id ORDER BY started_at_ms DESC, id DESC
        ) AS rn
          FROM job_runs
      ) WHERE rn <= ?
    `).all(size).map((row) => row.id);
  }

  return {
    createJob,
    updateJob,
    deleteJob,
    listJobs,
    getJob,
    listJobRuns,
    getJobRun,
    startRun,
    finishRun,
    markLostRuns,
    pruneRuns,
    listSurvivingRunIds,
  };
}

function insertMigratedJob(d, row) {
  d.prepare(`
    INSERT INTO jobs
      (id, name, action_kind, action_ref, prompt, config_json, trigger_kind, trigger_spec,
       delivery, thread_id, enabled, paused_reason, paused_at_ms, requires_connection,
       next_run_at_ms, last_run_at_ms, last_ok_at_ms, consecutive_failures, probe_attempts,
       last_probe_at_ms, timeout_ms, source, legacy_ref, created_at_ms, updated_at_ms)
    VALUES
      (@id, @name, @action_kind, @action_ref, @prompt, @config_json, @trigger_kind, @trigger_spec,
       @delivery, @thread_id, @enabled, @paused_reason, @paused_at_ms, @requires_connection,
       @next_run_at_ms, @last_run_at_ms, @last_ok_at_ms, @consecutive_failures, @probe_attempts,
       @last_probe_at_ms, @timeout_ms, @source, @legacy_ref, @created_at_ms, @updated_at_ms)
  `).run(row);
}

/**
 * One-time data migration, run by MIGRATIONS[91].
 *
 * Deterministic and idempotent: a row whose `legacy_ref` is already present is
 * skipped, so a second run inserts nothing and the legacy `tasks` / `skills` rows
 * are left exactly as they were. (migration 97 drops `tasks` later in the
 * ladder; that does not affect this step, which runs at 91 on a brain that still
 * has the table — see the note on the `tasks` pass below.)
 *
 * Tasks → jobs:
 *   status IN ('pending','paused')
 *   AND (non-empty schedule OR type='once')
 *   AND NOT Slack-backed (skill IN SLACK_BACKED_SKILLS OR title LIKE 'Slack:%')
 *   action_kind='skill'/action_ref=tasks.skill when tasks.skill is set, else
 *   action_kind='prompt' with the buildJobPrompt() text; paused → enabled=0,
 *   paused_reason='user'; delivery='inbox'; legacy_ref='task:<id>'.
 *
 * Skills → jobs:
 *   enabled AND trigger_type='interval' (the historical dispatch set)
 *   AND name NOT IN INTERNAL_SCHEDULED_SKILLS
 *   AND name is not already the action_ref of a task-derived job (this is what
 *   prevents a second morning-briefing — the task and the skill are the same
 *   work) → action_kind='skill', delivery='silent', enabled=1,
 *   legacy_ref='skill:<name>'.
 *
 * `next_run_at_ms` is computed from each row's schedule at `now`.
 *
 * @param {Object} d - open better-sqlite3 handle (the migration's own handle)
 * @param {{now?: number}} [opts]
 * @returns {{tasks: number, skills: number, skipped: number}}
 */
function migrateLegacyScheduledWork(d, { now = Date.now() } = {}) {
  const at = typeof now === 'function' ? now() : now;
  const result = { tasks: 0, skills: 0, skipped: 0 };
  if (!hasTable(d, 'jobs')) return result;

  const seen = new Set(
    d.prepare('SELECT legacy_ref FROM jobs WHERE legacy_ref IS NOT NULL').all().map((row) => row.legacy_ref)
  );
  // The action_ref of every job that came from a task — in this run or a
  // previous one — so the skills pass cannot re-migrate the same work.
  const taskMigratedRefs = new Set(
    d.prepare("SELECT action_ref FROM jobs WHERE legacy_ref LIKE 'task:%' AND action_ref IS NOT NULL").all()
      .map((row) => row.action_ref)
  );

  // This pass STAYS even though migration 97 drops `tasks`.
  // It is the body of MIGRATIONS[91], and the ladder runs in order — a v90 brain
  // replaying 1..97 still has `tasks` on disk at step 91 (only step 97 removes it),
  // and a fresh install never runs a migration body at all. Removing it would
  // silently drop the job set (11 tasks + 1 skill → 12 jobs) for any brain
  // upgrading from <=90, i.e. rewrite frozen migration history. `hasTable` still
  // guards the post-97 case (an old build re-running this op against a v97 schema).
  if (hasTable(d, 'tasks')) {
    const tasks = d.prepare(
      "SELECT * FROM tasks WHERE status IN ('pending','paused') ORDER BY created_at, id"
    ).all();
    for (const task of tasks) {
      const legacyRef = `task:${task.id}`;
      if (seen.has(legacyRef)) { result.skipped += 1; continue; }
      const slackBacked = SLACK_BACKED_SKILLS.includes(task.skill)
        || String(task.title || '').startsWith('Slack:');
      if (slackBacked) { result.skipped += 1; continue; }

      const schedule = typeof task.schedule === 'string' ? task.schedule.trim() : '';
      const oneShot = task.type === 'once';
      if (schedule === '' && !oneShot) { result.skipped += 1; continue; }

      let triggerKind;
      let triggerSpec;
      if (schedule !== '') {
        const parsed = normalizeSkillSchedule({ schedule });
        if (parsed.kind === 'invalid') {
          console.warn(`[brain] migration 91: skipped task ${task.id} — unparseable schedule ${JSON.stringify(schedule)}`);
          result.skipped += 1;
          continue;
        }
        triggerKind = parsed.kind === 'calendar' ? 'calendar' : 'interval';
        triggerSpec = parsed.kind === 'calendar' ? parsed.expression : schedule;
      } else {
        triggerKind = 'once';
        triggerSpec = toIsoInstant(task.due_at) || toIsoInstant(task.next_run_at) || new Date(at).toISOString();
      }

      const paused = task.status === 'paused';
      const actionKind = task.skill ? 'skill' : 'prompt';
      insertMigratedJob(d, {
        id: newId('job_'),
        name: truncate(task.title || task.id, NAME_MAX),
        action_kind: actionKind,
        action_ref: actionKind === 'skill' ? task.skill : null,
        prompt: actionKind === 'prompt' ? buildJobPrompt(task) : null,
        config_json: '{}',
        trigger_kind: triggerKind,
        trigger_spec: triggerSpec,
        delivery: 'inbox',
        thread_id: null,
        enabled: paused ? 0 : 1,
        paused_reason: paused ? 'user' : null,
        paused_at_ms: null,
        requires_connection: null,
        next_run_at_ms: nextRunAtMsFor({ trigger_kind: triggerKind, trigger_spec: triggerSpec }, { now: at }),
        last_run_at_ms: null,
        last_ok_at_ms: null,
        consecutive_failures: 0,
        probe_attempts: 0,
        last_probe_at_ms: null,
        timeout_ms: DEFAULT_JOB_TIMEOUT_MS,
        source: 'migrated',
        legacy_ref: legacyRef,
        created_at_ms: at,
        updated_at_ms: at,
      });
      if (actionKind === 'skill') taskMigratedRefs.add(task.skill);
      result.tasks += 1;
    }
  }

  if (hasTable(d, 'skills')) {
    const skills = d.prepare(
      "SELECT * FROM skills WHERE enabled = 1 AND trigger_type = 'interval' ORDER BY name"
    ).all();
    for (const skill of skills) {
      const legacyRef = `skill:${skill.name}`;
      if (seen.has(legacyRef)) { result.skipped += 1; continue; }
      if (INTERNAL_SCHEDULED_SKILLS.includes(skill.name)) { result.skipped += 1; continue; }
      if (taskMigratedRefs.has(skill.name)) { result.skipped += 1; continue; }

      const parsed = normalizeSkillSchedule(parseJsonText(skill.trigger_config, {}));
      if (parsed.kind === 'invalid') { result.skipped += 1; continue; }
      const triggerKind = parsed.kind === 'calendar' ? 'calendar' : 'interval';
      const triggerSpec = parsed.kind === 'calendar' ? parsed.expression : `every ${parsed.intervalMs / 1000}s`;

      insertMigratedJob(d, {
        id: newId('job_'),
        name: truncate(skill.name, NAME_MAX),
        action_kind: 'skill',
        action_ref: skill.name,
        prompt: null,
        config_json: '{}',
        trigger_kind: triggerKind,
        trigger_spec: triggerSpec,
        delivery: 'silent',
        thread_id: null,
        enabled: 1,
        paused_reason: null,
        paused_at_ms: null,
        requires_connection: null,
        next_run_at_ms: nextRunAtMsFor({ trigger_kind: triggerKind, trigger_spec: triggerSpec }, { now: at }),
        last_run_at_ms: null,
        last_ok_at_ms: null,
        consecutive_failures: 0,
        probe_attempts: 0,
        last_probe_at_ms: null,
        timeout_ms: DEFAULT_JOB_TIMEOUT_MS,
        source: 'migrated',
        legacy_ref: legacyRef,
        created_at_ms: at,
        updated_at_ms: at,
      });
      result.skills += 1;
    }
  }

  return result;
}

module.exports = createJobStoreModule;
// Statics: migrateLegacyScheduledWork is called by MIGRATIONS[91] with the
// migration's own handle. buildJobPrompt is no longer re-exported from here —
// it lives in the require-free leaf jobs/job-defaults.js, which loops/tasks.js
// and jobs/job-runner.js both import directly.
module.exports.migrateLegacyScheduledWork = migrateLegacyScheduledWork;
module.exports.INTERNAL_SCHEDULED_SKILLS = INTERNAL_SCHEDULED_SKILLS;
module.exports.SLACK_BACKED_SKILLS = SLACK_BACKED_SKILLS;
module.exports.ACTION_KINDS = ACTION_KINDS;
module.exports.TRIGGER_KIND_VALUES = TRIGGER_KIND_VALUES;
module.exports.DELIVERIES = DELIVERIES;
module.exports.RUN_STATUSES = RUN_STATUSES;
module.exports.RESULT_TEXT_MAX = RESULT_TEXT_MAX;
