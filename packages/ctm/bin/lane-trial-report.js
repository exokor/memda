#!/usr/bin/env node
'use strict';

// (the column table,
// the two-arm lane TRIAL's read-only metrics report.
//
//   node packages/ctm/bin/lane-trial-report.js [--data-dir <dir>] [--repo <git dir>]
//        [--trial <id>] [--json]
//
// READ-ONLY, ALWAYS. Every database is opened with `{ readOnly: true, fileMustExist: true }` — the
// LIVE core.db / usage.db / memda-brain.db are never written, never migrated and never WAL-flushed.
// Git runs through `execFileSync` (this is a CLI, not CTM's serving thread — bin/main-thread-lint.js
// scans lib/ and server/, not bin/) with argv arrays, never a shell, and only reads (`rev-list`,
// `log`).
//
// THE AGGREGATION LIVES IN lib/lane-trial/report.js#buildTrialReport (pure); this file only READS the
// rows and prints. The reverted-job set comes from the SHARED rule
// (lib/lane-trial/guardrail.js#evaluateGuardrail) — there is no second revert rule here — and the
// landing jobs are the landing queue's OWN reader (lib/landing/queue.js#listJobs).
//
// OUTPUT IS AGGREGATES ONLY — counts, rates, dollars, medians. Never a prompt, a report, a ruling
// text, a key or an env value. No session id or uuid is printed.
//
// usage:
//   node bin/lane-trial-report.js [--data-dir <dir>] [--repo <git dir>] [--trial <id>] [--json]

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const { buildTrialReport, REWORK_LABELS } = require('../lib/lane-trial/report');
const { resolveDataDir } = require('./lead-scorecard');
const { evaluateGuardrail } = require('../lib/lane-trial/guardrail');

/** The stdout/stderr cap for the git reads: a busy log is not a reason to truncate silently. */
const GIT_MAX_BUFFER = 16 * 1024 * 1024;

class UsageError extends Error {}

function usage() {
  return [
    'usage: node bin/lane-trial-report.js [--data-dir <dir>] [--repo <git dir>] [--trial <id>] [--json]',
    '  --data-dir <dir>  directory holding core.db, usage.db and (optionally) memda-brain.db',
    '                    (default: the CTM data dir — resolved as bin/lead-scorecard.js resolves it)',
    '  --repo <git dir>  the repo to read git facts from (reverts, receipt violations); read-only',
    '  --trial <id>      the trial to report (default: the newest non-ended trial, else the newest)',
    '  --json            print the report as JSON instead of the human table',
    '',
    'Read-only: opens core.db, usage.db and memda-brain.db with { readOnly: true }. Prints aggregates',
    'only — no prompt, report, ruling, key, env value, session id or uuid.',
    'With no trial recorded, prints "no lane trial recorded" and exits 0.',
  ].join('\n');
}

function parseArgs(argv) {
  const parsed = { dataDir: null, repo: null, trial: null, json: false, help: false };
  const valued = ['--data-dir', '--repo', '--trial'];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { parsed.help = true; continue; }
    if (arg === '--json') { parsed.json = true; continue; }
    if (valued.includes(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} needs a value`);
      i += 1;
      if (arg === '--data-dir') parsed.dataDir = value;
      else if (arg === '--repo') parsed.repo = value;
      else parsed.trial = value;
      continue;
    }
    throw new UsageError(`unknown option ${arg}`);
  }
  return parsed;
}

/* ------------------------------------------------------------------ *
 * read-only sqlite helpers (tolerant: a missing table reads as empty)
 * ------------------------------------------------------------------ */

function openReadOnlyDb(dbPath) {
  return new DatabaseSync(dbPath, { readOnly: true, fileMustExist: true });
}

/** True when the handle holds `name` — false for a missing table or an unreadable file. */
function hasTable(handle, name) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return false;
  try {
    return Boolean(handle.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  } catch {
    // expected: a handle that cannot read sqlite_master (a torn/absent file) reads as empty
    return false;
  }
}

/** The columns of `name`, or an empty set — the tolerant SELECT-list seam. */
function tableColumns(handle, name) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return new Set();
  try {
    return new Set(handle.prepare(`PRAGMA table_info(${name})`).all().map((row) => String(row.name)));
  } catch {
    // expected: a missing/unreadable table has no columns — the read above is skipped by the caller
    return new Set();
  }
}

/** A tolerant SELECT list: a column the schema predates is read as NULL rather than failing. */
function selectColumns(cols, names) {
  return names.map((name) => (cols.has(name) ? name : `NULL AS ${name}`)).join(', ');
}

/** All rows of a table (tolerantly), never throwing — an absent table yields []. */
function readRows(handle, table, names) {
  if (!handle || !hasTable(handle, table)) return [];
  const cols = tableColumns(handle, table);
  try {
    return handle.prepare(`SELECT ${selectColumns(cols, names)} FROM ${table}`).all();
  } catch (error) {
    // REPORT: a table that is present but unreadable contributes nothing to the report
    console.warn(`[lane-trial-report] could not read ${table}: ${(error && error.message) || error}`);
    return [];
  }
}

/* ------------------------------------------------------------------ *
 * the reads
 * ------------------------------------------------------------------ */

/** The camelCase trial row (lib/lane-trial/store.js#toTrialRow) the report and the guardrail read. */
function toTrialRow(row) {
  return {
    id: String(row.id), programId: String(row.program_id), title: String(row.title || ''),
    armBModel: String(row.arm_b_model || ''), reviewerModel: String(row.reviewer_model || ''),
    reviewerRoute: String(row.reviewer_route || ''), basisRulingId: String(row.basis_ruling_id || ''),
    allocation: String(row.allocation || ''), targetPerArm: Number(row.target_per_arm),
    state: String(row.state), createdAt: row.created_at == null ? '' : String(row.created_at),
  };
}

/** The trial to report: `--trial <id>`, else the newest non-ended, else the newest, else null. */
function pickTrial(coreDb, trialId) {
  const rows = readRows(coreDb, 'lane_trials', [
    'id', 'program_id', 'title', 'arm_b_model', 'reviewer_model', 'reviewer_route', 'basis_ruling_id',
    'allocation', 'target_per_arm', 'state', 'pause_json', 'created_at', 'updated_at',
  ]);
  if (!rows.length) return null;
  let chosen = null;
  if (trialId) chosen = rows.find((row) => String(row.id) === String(trialId)) || null;
  else {
    const live = rows.filter((row) => String(row.state) !== 'ended');
    const pool = live.length ? live : rows;
    chosen = pool.slice().sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))[0] || null;
  }
  return chosen ? toTrialRow(chosen) : null;
}

/** The enrollment rows of a trial, camelCased. */
function readEnrollments(coreDb, trialId) {
  return readRows(coreDb, 'lane_trial_enrollments', ['ticket_id', 'trial_id', 'arm', 'seq', 'lead_model', 'enrolled_at', 'alloc_json'])
    .filter((row) => String(row.trial_id) === String(trialId))
    .map((row) => ({
      ticketId: String(row.ticket_id), trialId: String(row.trial_id), arm: String(row.arm),
      seq: Number(row.seq), leadModel: String(row.lead_model || ''), enrolledAt: String(row.enrolled_at || ''),
      allocJson: row.alloc_json == null ? null : String(row.alloc_json),
    }));
}

/** The program's lanes, camelCased (only the columns the report reads). */
function readLanes(coreDb, programId) {
  return readRows(coreDb, 'program_lanes', [
    'ticket_id', 'program_id', 'slug', 'title', 'lane_class', 'ctm_session_id', 'harness',
    'model_choice_json', 'ended_json', 'created_at', 'updated_at',
  ])
    .filter((row) => String(row.program_id) === String(programId))
    .map((row) => ({
      ticketId: String(row.ticket_id), programId: String(row.program_id), slug: String(row.slug || ''),
      title: String(row.title || ''), laneClass: String(row.lane_class || ''),
      ctmSessionId: row.ctm_session_id == null ? null : String(row.ctm_session_id),
      modelChoice: parseJsonColumn(row.model_choice_json),
      ended: parseJsonColumn(row.ended_json),
    }));
}

/** The checkpoint reviews of a trial's tickets, camelCased. */
function readReviews(coreDb, trialId) {
  return readRows(coreDb, 'checkpoint_reviews', [
    'id', 'ticket_id', 'trial_id', 'kind', 'tree', 'head', 'round', 'worker_ctm_session_id',
    'reviewer_model', 'reviewer_route', 'state', 'verdict', 'confidence', 'findings_count',
    'requested_at', 'settled_at',
  ])
    .filter((row) => String(row.trial_id) === String(trialId))
    .map((row) => ({
      ticketId: String(row.ticket_id), kind: String(row.kind || ''), tree: row.tree == null ? null : String(row.tree),
      head: row.head == null ? null : String(row.head), state: String(row.state || ''),
      verdict: row.verdict == null ? null : String(row.verdict),
      confidence: row.confidence == null ? null : Number(row.confidence),
      findingsCount: row.findings_count == null ? null : Number(row.findings_count),
      requestedAt: row.requested_at == null ? null : String(row.requested_at),
    }));
}

/** The worker rows (the descendant tree + reviewer flags + brain labels), camelCased. */
function readWorkers(coreDb, labelByWorker) {
  return readRows(coreDb, 'worker_sessions', ['ctm_session_id', 'parent_ctm_session_id', 'model', 'launch_json'])
    .map((row) => ({
      ctmSessionId: String(row.ctm_session_id), parentCtmSessionId: String(row.parent_ctm_session_id || ''),
      model: String(row.model || ''), launchJson: row.launch_json == null ? '' : String(row.launch_json),
      label: labelByWorker.get(String(row.ctm_session_id)) || '',
    }));
}

/** The rework labels the brain recorded for delegated workers: worker_id -> label. */
function readHelperLabels(brainDb) {
  const map = new Map();
  if (!brainDb) return map;
  for (const row of readRows(brainDb, 'helper_outcomes', ['worker_id', 'kind', 'decision', 'label'])) {
    if (String(row.kind) !== 'delegate') continue;
    const workerId = String(row.worker_id || '');
    if (!workerId) continue;
    const label = String(row.label == null ? row.decision : row.label);
    // A worker resumed across generations carries one delegate row per launch; reworked/redone wins
    // over accepted, so the rework count never depends on the read order of those rows.
    if (REWORK_LABELS.has(label.trim().toLowerCase()) || !map.has(workerId)) map.set(workerId, label);
  }
  return map;
}

/** The question rows owner_corrections counts: program (by ticket) and owner (by session). */
function readQuestions(coreDb, sessionIds) {
  const out = [];
  const wanted = new Set(sessionIds.map(String));
  for (const row of readRows(coreDb, 'program_questions', ['ticket_id', 'decided_by'])) {
    out.push({ kind: 'program', ticketId: String(row.ticket_id || ''), decidedBy: String(row.decided_by || '') });
  }
  for (const row of readRows(coreDb, 'owner_questions', ['asker_session_id', 'state'])) {
    const sessionId = String(row.asker_session_id || '');
    if (wanted.has(sessionId)) out.push({ kind: 'owner', sessionId });
  }
  return out;
}

/** The arm's usage calls, as `report.js` consumes them. */
function readUsage(usageDb, sessionIds) {
  if (!sessionIds.length) return [];
  const cols = tableColumns(usageDb, 'usage_calls');
  if (!cols.size) return [];
  const select = selectColumns(cols, ['session_id', 'model', 'cost_micros']);
  const out = [];
  // A trial's session set is small (its lanes + their workers); chunk the IN list to stay well under
  // SQLite's parameter cap and keep each statement readable.
  const CHUNK = 400;
  for (let start = 0; start < sessionIds.length; start += CHUNK) {
    const chunk = sessionIds.slice(start, start + CHUNK);
    const placeholders = chunk.map(() => '?').join(', ');
    for (const row of usageDb.prepare(`SELECT ${select} FROM usage_calls WHERE session_id IN (${placeholders})`).all(...chunk)) {
      out.push({ sessionId: String(row.session_id), model: String(row.model || ''), costMicros: Number(row.cost_micros) || 0 });
    }
  }
  return out;
}

function parseJsonColumn(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(String(value));
  } catch {
    // expected: a corrupt/hand-edited JSON column degrades to null, never a crash
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * git reads (read-only, argv only, never a shell)
 * ------------------------------------------------------------------ */

/** Run git in `cwd`, argv only, capturing `{ok, stdout, stderr, status}` — never throws. */
function gitRun(cwd, args) {
  try {
    const stdout = execFileSync('git', args, {
      cwd, encoding: 'utf8', maxBuffer: GIT_MAX_BUFFER, stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, stdout: String(stdout), stderr: '', status: 0 };
  } catch (error) {
    // expected: a git command that legitimately exits non-zero (a missing ref, an empty range)
    const stdout = error && error.stdout !== undefined ? String(error.stdout) : '';
    const stderr = error && error.stderr !== undefined ? String(error.stderr) : '';
    return { ok: false, stdout, stderr: stderr || (error && error.message ? String(error.message) : 'git failed'), status: error && typeof error.status === 'number' ? error.status : null };
  }
}

/** Is `dir` inside a git work tree? */
function isGitDir(dir) {
  if (!dir) return false;
  const result = gitRun(dir, ['rev-parse', '--is-inside-work-tree']);
  return result.ok && result.stdout.trim() === 'true';
}

/**
 * Every commit of a landed job's range as `{oid, tree, isMerge, cleanMergeReplay}` — from ONE
 * `git log --format=%H%x09%T%x09%P <base>..<tip>`. A job with no recorded range contributes nothing.
 */
function jobCommitsOf(repoRoot, job) {
  const progress = job && job.progress && typeof job.progress === 'object' ? job.progress : {};
  const base = String(progress.baseOid || progress.base || '');
  const tip = String(progress.tipOid || progress.integrationOid || progress.tip || '');
  if (!base || !tip) return [];
  const result = gitRun(repoRoot, ['log', '--format=%H%x09%T%x09%P', `${base}..${tip}`]);
  if (!result.ok) return [];
  const commits = [];
  for (const line of result.stdout.split('\n')) {
    const [oid, tree, parents = ''] = line.split('\t');
    if (!oid || !tree) continue;
    commits.push({
      oid: oid.trim(), tree: tree.trim(),
      isMerge: parents.trim().split(/\s+/).filter(Boolean).length > 1,
      cleanMergeReplay: progress.cleanMergeReplay === true,
    });
  }
  return commits;
}

/** The landed diff's top-level areas + changed-line count for a lane, from its landed jobs. */
function laneDiffOf(jobs, lane, branch) {
  const areas = new Set();
  let changedLines = 0;
  for (const job of jobs) {
    if (String(job.state) !== 'landed') continue;
    const session = job.submittedBy ? String(job.submittedBy.session || '') : '';
    const matches = (session && lane.ctmSessionId && session === String(lane.ctmSessionId))
      || (job.branch && branch && String(job.branch) === branch);
    if (!matches) continue;
    const paths = jobPaths(job);
    for (const entry of paths || []) {
      const segment = String(entry).split('/')[0];
      if (segment) areas.add(segment);
    }
    const stats = job.diffStats && typeof job.diffStats === 'object' ? job.diffStats : (job.progress && typeof job.progress === 'object' ? job.progress : {});
    changedLines += Number(stats.changedLines) || 0;
  }
  return { areas: [...areas], changedLines };
}

function jobPaths(job) {
  for (const key of ['changedPaths', 'changed_paths', 'paths', 'files']) {
    const value = job ? job[key] : null;
    if (Array.isArray(value)) return value.map(String).filter(Boolean);
  }
  return null;
}

/** All git facts the report needs: reverts (the rule), commit ranges and per-lane diffs. */
async function readGitFacts({ repoRoot, trial, coreDb, landedJobs }) {
  const empty = { revertedJobIds: [], jobCommits: {}, laneDiff: {} };
  if (!repoRoot || !isGitDir(repoRoot)) return empty;
  let listJobs = null;
  let landingRoot = null;
  try {
    listJobs = require('../lib/landing/queue').listJobs;
    landingRoot = require('../lib/landing/rewake-watch').landingRootFor(repoRoot);
  } catch (error) {
    // REPORT: without the landing readers the reverted set is empty; the rest of the report stands
    console.warn(`[lane-trial-report] landing readers unavailable: ${(error && error.message) || error}`);
  }
  let revertedJobIds = [];
  if (trial && typeof listJobs === 'function' && landingRoot) {
    // THE shared rule — never a second revert rule. Its git read goes through the sync CLI runner.
    const verdict = await evaluateGuardrail({ trial }, {
      db: coreDb, listJobs, landingRoot, repoRoot,
      git: async (cwd, args) => gitRun(cwd, args),
    });
    revertedJobIds = Array.isArray(verdict.reverted_job_ids) ? verdict.reverted_job_ids : [];
  }
  const jobCommits = {};
  for (const job of landedJobs) {
    const commits = jobCommitsOf(repoRoot, job);
    if (commits.length) jobCommits[String(job.id)] = commits;
  }
  return { revertedJobIds, jobCommits, laneDiff: {} };
}

/* ------------------------------------------------------------------ *
 * rendering
 * ------------------------------------------------------------------ */

function pad(value, width) { const s = String(value); return s.length >= width ? `${s} ` : s.padEnd(width); }
function padLeft(value, width) { return String(value).padStart(width); }
function money(value) { return value === null || value === undefined ? 'n/a' : `$${Number(value).toFixed(4)}`; }
function show(value) { return value === null || value === undefined ? 'n/a' : String(value); }

function renderArmLines(arm) {
  const cost = arm.cost;
  return [
    `arm ${arm.arm}: enrolled ${arm.enrolled} · ended ${arm.ended} · open ${arm.open} · landed ${arm.landed}`,
    `  landed_clean ${arm.landed_clean} · clean_rate ${show(arm.clean_rate)} [${show(arm.clean_rate_ci.lo)}, ${show(arm.clean_rate_ci.hi)}]`,
    `  rework ${arm.rework} · fixes_7d ${arm.fixes_7d} · owner_corrections ${arm.owner_corrections}`,
    `  cost: total ${money(cost.total_usd)} = lead ${money(cost.lead_usd)} + workers ${money(cost.workers_usd)} + reviewers ${money(cost.reviewers_usd)} · per_landed ${money(cost.per_landed_usd)}`,
    `  by model: ${Object.entries(cost.by_model).map(([model, usd]) => `${model}=${money(usd)}`).join(' ') || 'n/a'}`,
    `  checkpoints: diff ${arm.checkpoints.diff} · plan ${arm.checkpoints.plan} · approve ${arm.checkpoints.approve} · request_changes ${arm.checkpoints.request_changes} · confirmed_catches ${arm.checkpoints.confirmed_catches} · invalid ${arm.checkpoints.invalid} · median_confidence approve ${show(arm.checkpoints.median_confidence.approve)} / request_changes ${show(arm.checkpoints.median_confidence.request_changes)}`,
    `  receipt_violations ${show(arm.receipt_violations)} · plan_compliance ${show(arm.plan_compliance)} · escalations ${arm.escalations.count} ${Object.keys(arm.escalations.by_trigger).length ? `(${Object.entries(arm.escalations.by_trigger).map(([k, v]) => `${k}=${v}`).join(' ')})` : ''}`.trimEnd(),
  ];
}

function renderText(report, options = {}) {
  const lines = [];
  lines.push(`lane trial report  trial ${report.trial ? report.trial.state : 'n/a'} (n per arm below; aggregates only)`);
  lines.push('');
  lines.push(...renderArmLines(report.arms.A));
  lines.push('');
  lines.push(...renderArmLines(report.arms.B));
  lines.push('');
  lines.push(`verdict: ${report.verdict.line}`);
  lines.push('');
  if (!options.repo) lines.push('note: no --repo given — the git-derived columns (receipt_violations, the revert set) are read as empty.');
  lines.push('read-only: core.db / usage.db / memda-brain.db opened with { readOnly: true }; no prompt, report, ruling, key, env value, session id or uuid is printed.');
  return lines.join('\n');
}

/* ------------------------------------------------------------------ *
 * run
 * ------------------------------------------------------------------ */

/** Open a DB by path, or null when the file is absent — read-only and file-must-exist either way. */
function openIfPresent(dbPath) {
  try {
    if (!fs.existsSync(dbPath)) return null;
    return openReadOnlyDb(dbPath);
  } catch (error) {
    // REPORT: an unopenable database reads as absent; the report still prints what it can
    console.warn(`[lane-trial-report] could not open ${path.basename(dbPath)} read-only: ${(error && error.message) || error}`);
    return null;
  }
}

/**
 * The whole report over the live (read-only) data dir. Returns `{report}` or `{noTrial:true}`.
 * Never writes.
 */
async function collect(args) {
  const dataDir = resolveDataDir(args.dataDir);
  const coreDb = openIfPresent(path.join(dataDir, 'core.db'));
  const usageDb = openIfPresent(path.join(dataDir, 'usage.db'));
  const brainDb = openIfPresent(path.join(dataDir, 'memda-brain.db'));
  try {
    if (!coreDb || !hasTable(coreDb, 'lane_trials')) return { noTrial: true };
    const trial = pickTrial(coreDb, args.trial);
    if (!trial) return { noTrial: true };
    const enrollments = readEnrollments(coreDb, trial.id);
    const lanes = readLanes(coreDb, trial.programId);
    const reviews = readReviews(coreDb, trial.id);
    const labelByWorker = readHelperLabels(brainDb);
    const workers = coreDb && hasTable(coreDb, 'worker_sessions') ? readWorkers(coreDb, labelByWorker) : [];
    const laneSessionIds = lanes.map((lane) => lane.ctmSessionId).filter(Boolean);
    const workerSessionIds = workers.map((row) => row.ctmSessionId);
    const questions = readQuestions(coreDb, [...laneSessionIds, ...workerSessionIds]);
    const usage = usageDb ? readUsage(usageDb, [...new Set([...laneSessionIds, ...workerSessionIds])]) : [];

    const repoRoot = args.repo ? path.resolve(args.repo) : null;
    const landingJobs = repoRoot ? readLandingJobsSafe(repoRoot) : [];
    const gitFacts = await readGitFacts({ repoRoot, trial, coreDb, landedJobs: landingJobs });
    // The per-lane diff facts (plan_compliance) are derived from the jobs themselves.
    const laneDiff = {};
    for (const lane of lanes) {
      laneDiff[String(lane.ticketId)] = laneDiffOf(landingJobs, lane, laneBranchOf(lane));
    }
    const report = buildTrialReport({
      trial, enrollments, lanes, jobs: landingJobs, reviews, usage, workers, questions,
      gitFacts: { ...gitFacts, laneDiff },
    });
    return { report };
  } finally {
    for (const handle of [coreDb, usageDb, brainDb]) { if (handle) { try { handle.close(); } catch { /* expected: closing a handle that failed to open */ } } }
  }
}

function laneBranchOf(lane) {
  const slug = lane && lane.slug ? String(lane.slug) : '';
  const ticket = lane && lane.ticketId ? String(lane.ticketId) : '';
  return slug && ticket ? `${slug}-${ticket.slice(-6)}` : '';
}

function readLandingJobsSafe(repoRoot) {
  try {
    const { listJobs } = require('../lib/landing/queue');
    const { landingRootFor } = require('../lib/landing/rewake-watch');
    return listJobs(landingRootFor(repoRoot)) || [];
  } catch (error) {
    // REPORT: an unreadable landing dir costs the job-derived columns only; the report still prints
    console.warn(`[lane-trial-report] landing jobs unavailable: ${(error && error.message) || error}`);
    return [];
  }
}

/**
 * The CLI entry. `out` defaults to `process.stdout` (a `write`-able sink) so a unit test can run the
 * whole CLI in-process. Returns the process exit code (0 on success, 2 on a usage error, 1 on an
 * unexpected failure).
 *
 * @param {string[]} argv
 * @param {{out?:{write:Function}, err?:{write:Function}}} [io]
 * @returns {Promise<number>}
 */
async function main(argv, io = {}) {
  const out = io.out || process.stdout;
  const err = io.err || process.stderr;
  let args;
  try {
    args = parseArgs(argv || []);
  } catch (error) {
    if (error instanceof UsageError) { err.write(`lane-trial-report: ${error.message}\n${usage()}\n`); return 2; }
    throw error;
  }
  if (args.help) { out.write(`${usage()}\n`); return 0; }
  try {
    const { report, noTrial } = await collect(args);
    if (noTrial) { out.write('no lane trial recorded\n'); return 0; }
    if (args.json) out.write(`${JSON.stringify(report, null, 2)}\n`);
    else out.write(`${renderText(report, { repo: args.repo })}\n`);
    return 0;
  } catch (error) {
    // REPORT: an unexpected failure is reported to stderr and answered with exit 1 (never a write)
    err.write(`lane-trial-report: ${error && error.stack ? error.stack : error}\n`);
    return 1;
  }
}

module.exports = {
  main,
  parseArgs,
  openReadOnlyDb,
  hasTable,
  tableColumns,
  selectColumns,
  pickTrial,
  readEnrollments,
  readLanes,
  readReviews,
  readWorkers,
  readHelperLabels,
  readQuestions,
  readUsage,
  gitRun,
  jobCommitsOf,
  laneDiffOf,
  renderText,
  collect,
  usage,
  UsageError,
};

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => { process.exitCode = code; })
    .catch((error) => {
      process.stderr.write(`lane-trial-report: ${error && error.stack ? error.stack : error}\n`);
      process.exitCode = 1;
    });
}
