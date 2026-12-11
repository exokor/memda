#!/usr/bin/env node
'use strict';

// The enforced final-review policy's read-only metrics report.
//
//   node packages/ctm/bin/final-review-report.js [--program <id>] [--since <ISO>] [--json]
//        [--data-dir <dir>] [--by-work-type] [--lanes-json <file>] [--work-type-map <file>]
//        [--repo <dir>] [--landing-root <dir>]
//
// READ-ONLY, ALWAYS. Both databases are opened with `{ readOnly: true, fileMustExist: true }` — the LIVE
// core.db / usage.db are never written, never migrated, never WAL-flushed. Every read is
// TOLERANT: a missing table/column reads as empty (an intermediate-schema fixture never throws).
// This is a CLI, not CTM's serving thread, so the sync `node:sqlite` opens and sync fs marker reads are
// fine here (bin/ is outside ../bin/main-thread-lint.js's lib/ + server/ scope).
//
// THE AGGREGATION IS PURE AND LIVES IN lib/lane-review/report.js#buildFinalReviewReport; this file only
// READS rows and prints. The confirmed-catch rule is lib/lane-trial/report.js:246-247 applied to heads
// — report.js is not changed. The warm-hit ratio is computed by its own query, packaged as
// `--json`'s `warm_hit_ratio`.
//
// OUTPUT IS AGGREGATES ONLY — counts, rates, dollars and percentiles. Never a prompt, a report, a
// finding text, a ruling, a key or an env value. Review `text` is never printed.
//
// usage:
//   node bin/final-review-report.js [--program <id>] [--since <ISO>] [--json] [--data-dir <dir>]

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const { buildFinalReviewReport, renderText, confirmedCatchesOnHeads } = require('../lib/lane-review/report');
const { buildWorkTypeReport, renderWorkTypeText, detectEscapes, isLandSubjectForSlug, WORK_TYPE_ORDER } = require('../lib/lane-review/work-type-report');
// The PURE (pair_key,
// cell) aggregation behind `--by-cell`. Aggregates only — no ticket id, model id or session id.
const { buildCellReport, renderCellText } = require('../lib/lane-policy/cell-report');
const { resolveDataDir } = require('./lead-scorecard');

class UsageError extends Error {}

function usage() {
  return [
    'usage: node bin/final-review-report.js [--program <id>] [--since <ISO>] [--json] [--data-dir <dir>]',
    '                                          [--by-work-type] [--lanes-json <file>] [--work-type-map <file>] [--repo <dir>]',
    '  --program <id>      limit the report to one program\'s lanes (default: every lane)',
    '  --since <ISO>       only reviews requested at/after this instant',
    '  --json              print the report as JSON instead of the human table',
    '  --data-dir <dir>    directory holding core.db and usage.db',
    '                      (default: the CTM data dir — resolved as bin/lead-scorecard.js resolves it)',
    '  --by-work-type      the per-work-type report instead of the per-policy report',
    '  --by-cell           the per-(pair_key, cell) report over program_lane_outcomes',
    '  --lanes-json <file>  aggregate these per-lane records (record or census shape) instead of the DB',
    '  --work-type-map <file>  JSON { "<slug>": "<work_type>", ..., "protected": ["<slug>"] } for lanes',
    '                      with no declared work type (a lane marker\'s own workType wins over the map)',
    '  --repo <dir>        git repo for the 7-day escape detector (criteria a-c). Default: none — the',
    '                      git criteria are skipped and the output says so.',
    '  --landing-root <dir>  landing root holding the fix-requests/ and jobs/ JSON records read (read-only)',
    '                      as escape criteria (c)/(d). Default: resolved from --repo, else each lane\'s own',
    '                      repo root as lib/landing/rewake-watch.js#landingRootFor resolves it.',
    '',
    'Read-only: opens core.db and usage.db with { readOnly: true, fileMustExist: true }. Aggregates',
    'only — no prompt, report, finding text, ruling, key or env value is printed.',
  ].join('\n');
}

function parseArgs(argv) {
  const parsed = { program: null, since: null, dataDir: null, json: false, help: false,
    byWorkType: false, byCell: false, lanesJson: null, workTypeMap: null, repo: null, landingRoot: null };
  const valued = ['--program', '--since', '--data-dir', '--lanes-json', '--work-type-map', '--repo', '--landing-root'];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { parsed.help = true; continue; }
    if (arg === '--json') { parsed.json = true; continue; }
    if (arg === '--by-work-type') { parsed.byWorkType = true; continue; }
    if (arg === '--by-cell') { parsed.byCell = true; continue; }
    if (valued.includes(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} needs a value`);
      i += 1;
      if (arg === '--program') parsed.program = value;
      else if (arg === '--since') parsed.since = value;
      else if (arg === '--data-dir') parsed.dataDir = value;
      else if (arg === '--lanes-json') parsed.lanesJson = value;
      else if (arg === '--work-type-map') parsed.workTypeMap = value;
      else if (arg === '--repo') parsed.repo = value;
      else parsed.landingRoot = value;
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

/** Open a DB by path, or null when the file is absent — read-only and file-must-exist either way. */
function openIfPresent(dbPath) {
  try {
    if (!fs.existsSync(dbPath)) return null;
    return openReadOnlyDb(dbPath);
  } catch (error) {
    // REPORT: an unopenable database reads as absent; the report still prints what it can
    console.warn(`[final-review-report] could not open ${path.basename(dbPath)} read-only: ${(error && error.message) || error}`);
    return null;
  }
}

/** True when the handle holds `name` — false for a missing table or an unreadable file. */
function hasTable(handle, name) {
  if (!handle || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return false;
  try {
    return Boolean(handle.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  } catch {
    // expected: a handle that cannot read sqlite_master (a torn/absent file) reads as empty
    return false;
  }
}

/** The columns of `name`, or an empty set — the tolerant SELECT-list seam. */
function tableColumns(handle, name) {
  if (!handle || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return new Set();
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
    console.warn(`[final-review-report] could not read ${table}: ${(error && error.message) || error}`);
    return [];
  }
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
 * the reads
 * ------------------------------------------------------------------ */

/** The program's lanes (or every lane when no `--program`), camelCased to what the report reads. */
function readLanes(coreDb, programId) {
  return readRows(coreDb, 'program_lanes', ['ticket_id', 'program_id', 'slug', 'title', 'lane_class', 'ctm_session_id', 'repo_root', 'model_choice_json', 'waiting_on_json'])
    .filter((row) => !programId || String(row.program_id) === String(programId))
    .map((row) => ({
      ticketId: String(row.ticket_id), programId: String(row.program_id), slug: String(row.slug || ''),
      title: String(row.title || ''), laneClass: String(row.lane_class || ''),
      ctmSessionId: row.ctm_session_id == null ? null : String(row.ctm_session_id),
      repoRoot: row.repo_root == null ? '' : String(row.repo_root),
      waitingOn: parseJsonColumn(row.waiting_on_json),
      modelChoice: parseJsonColumn(row.model_choice_json),
    }));
}

/**
 * Each lane's landing-job state, keyed by ticket: the job the lane's own reports NAME
 * (lib/program/landing-job-of.js#landingJobIdOf — the repo's one id-choosing rule) read through the
 * landing queue's own reader. A lane with no repo root, no named job or no readable queue is ABSENT, so
 * the report states `unknown` rather than guessing ("if readable; else unknown"). Never throws.
 * @returns {object} ticketId -> job state string
 */
function readLandedByTicket(coreDb, lanes) {
  const out = {};
  let queue = null;
  let landingRootFor = null;
  let landingJobIdOf = null;
  try {
    queue = require('../lib/landing/queue');
    landingRootFor = require('../lib/landing/rewake-watch').landingRootFor;
    landingJobIdOf = require('../lib/program/landing-job-of').landingJobIdOf;
  } catch (error) {
    // REPORT: without the landing readers every lane's job state is unknown; the rest of the report stands
    console.warn(`[final-review-report] landing readers unavailable: ${(error && error.message) || error}`);
    return out;
  }
  const reportsByTicket = new Map();
  for (const row of readRows(coreDb, 'program_reports', ['id', 'ticket_id', 'landing_job_id', 'waiting_on_json'])) {
    const ticket = String(row.ticket_id);
    if (!reportsByTicket.has(ticket)) reportsByTicket.set(ticket, []);
    reportsByTicket.get(ticket).push({
      id: Number(row.id) || 0,
      landingJobId: row.landing_job_id == null ? null : String(row.landing_job_id),
      waitingOn: parseJsonColumn(row.waiting_on_json),
    });
  }
  for (const lane of lanes) {
    if (!lane.repoRoot) continue;
    const reports = (reportsByTicket.get(String(lane.ticketId)) || []).slice().sort((a, b) => b.id - a.id); // newest first
    let jobId = null;
    try {
      jobId = landingJobIdOf(lane, reports);
    } catch (error) {
      // REPORT: a corrupt waiting_on_json in one report costs this lane's job id only
      console.warn(`[final-review-report] landingJobIdOf failed for ${lane.ticketId}: ${(error && error.message) || error}`);
    }
    if (!jobId) continue;
    try {
      const job = queue.readJob(landingRootFor(lane.repoRoot), jobId);
      if (job && job.state) out[lane.ticketId] = String(job.state);
    } catch (error) {
      // REPORT: an unreadable queue root / job file leaves this lane `unknown`, never a thrown report
      console.warn(`[final-review-report] landing job ${jobId} unreadable for ${lane.ticketId}: ${(error && error.message) || error}`);
    }
  }
  return out;
}

/** Every final-review row of the given lanes (by ticket), camelCased as lib/lane-review/store.js maps them. */
function readReviews(coreDb, ticketIds) {
  const wanted = new Set(ticketIds.map(String));
  if (!wanted.size) return [];
  return readRows(coreDb, 'lane_final_reviews', [
    'id', 'ticket_id', 'round', 'head', 'merge_base', 'patch_id', 'lead_model', 'worker_ctm_session_id',
    'worker_generation', 'reviewer_mode', 'reviewer_reason', 'reviewer_model', 'reviewer_route', 'state',
    'verdict', 'confidence', 'findings_count', 'invalid_reason', 'escalated_trigger', 'requested_at', 'settled_at',
  ])
    .filter((row) => wanted.has(String(row.ticket_id)))
    .map((row) => ({
      id: String(row.id), ticketId: String(row.ticket_id), round: Number(row.round), head: String(row.head || ''),
      state: String(row.state || ''), verdict: row.verdict == null ? null : String(row.verdict),
      workerCtmSessionId: row.worker_ctm_session_id == null ? null : String(row.worker_ctm_session_id),
      workerGeneration: row.worker_generation == null ? null : Number(row.worker_generation),
      reviewerMode: row.reviewer_mode == null ? null : String(row.reviewer_mode),
      reviewerModel: String(row.reviewer_model || ''), confidence: row.confidence == null ? null : Number(row.confidence),
      escalatedTrigger: row.escalated_trigger == null ? null : String(row.escalated_trigger),
      requestedAt: row.requested_at == null ? null : String(row.requested_at),
      settledAt: row.settled_at == null ? null : String(row.settled_at),
      findings: [],
    }));
}

/** Attach each review's findings (lib/lane-review/store.js#toFindingRow shape) to its review row. */
function attachFindings(coreDb, reviews) {
  if (!reviews.length) return;
  const byId = new Map(reviews.map((row) => [row.id, row]));
  for (const row of readRows(coreDb, 'lane_review_findings', ['review_id', 'finding_id', 'status', 'severity', 'file', 'line', 'text'])) {
    const review = byId.get(String(row.review_id));
    if (!review) continue;
    review.findings.push({
      findingId: String(row.finding_id), status: String(row.status || ''), severity: String(row.severity || ''),
    });
  }
}

/** The four token columns + cost + ts, as the report consumes them, for the given sessions. */
function readUsage(usageDb, sessionIds) {
  const wanted = new Set(sessionIds.map(String).filter(Boolean));
  if (!usageDb || !wanted.size) return [];
  return readRows(usageDb, 'usage_calls', ['session_id', 'ts', 'model', 'cost_micros', 'input', 'output', 'cache_read', 'cache_write_5m', 'cache_write_1h'])
    .filter((row) => wanted.has(String(row.session_id)))
    .map((row) => ({
      sessionId: String(row.session_id), ts: Number(row.ts) || 0, model: String(row.model || ''),
      costMicros: Number(row.cost_micros) || 0, input: Number(row.input) || 0, output: Number(row.output) || 0,
      cacheRead: Number(row.cache_read) || 0, cacheWrite5m: Number(row.cache_write_5m) || 0, cacheWrite1h: Number(row.cache_write_1h) || 0,
    }));
}

/**
 * The generation boundaries of the given worker sessions: each session's archived generations
 * (`runtime_json.generations[].terminalAt`) plus its current generation (`generation` / `terminal_at`).
 * @returns {Array<{sessionId:string, generation:number, terminalAt:string}>}
 */
function readGenerations(coreDb, sessionIds) {
  const wanted = new Set(sessionIds.map(String).filter(Boolean));
  if (!wanted.size) return [];
  const out = [];
  for (const row of readRows(coreDb, 'worker_sessions', ['ctm_session_id', 'generation', 'created_at', 'terminal_at', 'runtime_json'])) {
    const sessionId = String(row.ctm_session_id);
    if (!wanted.has(sessionId)) continue;
    const runtime = parseJsonColumn(row.runtime_json) || {};
    for (const gen of Array.isArray(runtime.generations) ? runtime.generations : []) {
      if (!gen || typeof gen !== 'object') continue;
      out.push({ sessionId, generation: Number(gen.generation) || 1, terminalAt: gen.terminalAt == null ? '' : String(gen.terminalAt) });
    }
    out.push({ sessionId, generation: Number(row.generation) || 1, terminalAt: row.terminal_at == null ? '' : String(row.terminal_at) });
  }
  return out;
}

/**
 * The review policy recorded on a lane marker (`<repoRoot>/.git/ctm-program-lane.json`), or null. Sync
 * fs is fine in bin/. A missing `.git`, a missing marker or an unparsable one all answer null — the
 * report then falls back to "the lane has reviews → policy final".
 */
function readReviewPolicy(repoRoot) {
  const root = String(repoRoot || '').trim();
  if (!root) return null;
  try {
    const dotGit = path.join(root, '.git');
    let gitDir = dotGit;
    const stats = fs.statSync(dotGit);
    if (stats.isFile()) {
      const match = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
      if (!match) return null;
      gitDir = path.resolve(root, match[1].trim());
    }
    const raw = fs.readFileSync(path.join(gitDir, 'ctm-program-lane.json'), 'utf8');
    const marker = JSON.parse(raw);
    return marker && typeof marker.reviewPolicy === 'string' ? marker.reviewPolicy : null;
  } catch {
    // expected: no worktree / no marker / unparsable marker — the report states no policy rather than
    // failing the read (the lane_final_reviews rows still say the lane is final-policy once it has any)
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * `--by-work-type`: the review-level per-work-type report
 * ------------------------------------------------------------------ */

/** Read + parse a JSON file the caller named on the command line, or throw a UsageError. */
function readJsonFile(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    throw new UsageError(`cannot read JSON ${filePath}: ${(error && error.message) || error}`);
  }
}

/**
 * Normalize a `--work-type-map` document: string keys map a slug to its work type; the `protected` key
 * is the list of protected-overlay slugs. Anything else is ignored.
 * @param {object} raw
 * @returns {{bySlug:object, protectedSlugs:Set<string>}}
 */
function normalizeWorkTypeMap(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const bySlug = {};
  const protectedSlugs = new Set();
  for (const [key, value] of Object.entries(source)) {
    if (key === 'protected') {
      for (const slug of (Array.isArray(value) ? value : [])) protectedSlugs.add(String(slug));
      continue;
    }
    if (typeof value === 'string') bySlug[key] = value;
  }
  return { bySlug, protectedSlugs };
}

/**
 * A lane marker's OWN `workType`, read (read-only) from `<repoRoot>/.git/ctm-program-lane.json` — the
 * file lib/program/lane-marker.js writes. Null when there is no worktree, no marker, or no value.
 */
function readMarkerWorkType(repoRoot) {
  const root = String(repoRoot || '').trim();
  if (!root) return null;
  try {
    const dotGit = path.join(root, '.git');
    let gitDir = dotGit;
    const stats = fs.statSync(dotGit);
    if (stats.isFile()) {
      const match = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
      if (!match) return null;
      gitDir = path.resolve(root, match[1].trim());
    }
    const marker = JSON.parse(fs.readFileSync(path.join(gitDir, 'ctm-program-lane.json'), 'utf8'));
    return marker && typeof marker.workType === 'string' && marker.workType ? marker.workType : null;
  } catch {
    // expected: no worktree / no marker / unparsable marker — the caller falls back to the map
    return null;
  }
}

/**
 * The first-parent `main` history of a repo: one record per commit with its subject, body and files.
 * Tolerant — an unreadable repo (missing ref, no git) reads as []. Read-only: never writes.
 */
function readRepoCommits(repo) {
  const git = (args) => execFileSync('git', ['-C', String(repo), ...args], { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
  try {
    const headsRaw = git(['log', '--first-parent', 'main', '--format=%H%x1f%cI%x1f%s%x1f%b%x1e']);
    const namesRaw = git(['log', '--first-parent', 'main', '--name-only', '--format=%x1e%H']);
    const filesBySha = new Map();
    for (const chunk of namesRaw.split('\x1e')) {
      const lines = chunk.split('\n').map((line) => line.trim()).filter(Boolean);
      if (!lines.length) continue;
      filesBySha.set(lines[0], lines.slice(1));
    }
    const commits = [];
    for (const chunk of headsRaw.split('\x1e')) {
      if (!chunk.trim()) continue;
      const [sha, at, subject, ...body] = chunk.split('\x1f');
      const id = String(sha || '').trim();
      if (!id) continue;
      commits.push({ sha: id, at: String(at || '').trim(), subject: String(subject || ''), body: body.join('\x1f'), files: filesBySha.get(id) || [] });
    }
    return commits;
  } catch (error) {
    // REPORT: an unreadable repo (no `main`, not a git dir) contributes no commits — the report still prints
    console.warn(`[final-review-report] could not read git history of ${repo}: ${(error && error.message) || error}`);
    return [];
  }
}

/**
 * The land commits of one slug, matched by the module's EXACT-slug rule: `land(<slug>)` or
 * `land(<slug>-<6..8 lowercase hex>)`. A longer slug that merely STARTS with ours never matches — so
 * slug `queue-nits` does NOT match `land(queue-nits-b-1a2b3c)`.
 */
function landCommitsForSlug(commits, slug) {
  return (Array.isArray(commits) ? commits : [])
    .filter((commit) => commit && isLandSubjectForSlug(commit.subject, slug))
    .map((commit) => ({ sha: commit.sha, at: commit.at, files: commit.files }));
}

/* ------------------------------------------------------------------ *
 * the landing root's JSON record channels
 * ------------------------------------------------------------------ */

/**
 * Read + parse every `*.json` in a directory, read-only and tolerantly: a missing/unreadable directory
 * yields no records, and a torn/mismatched file is skipped (never a throw). Returns the parsed records
 * plus how many files were skipped.
 * @param {string} dir
 * @returns {{records:object[], skipped:number}}
 */
function readJsonDir(dir) {
  let names;
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith('.json'));
  } catch {
    // expected: no landing root / no such channel directory — the criteria that need it are simply absent
    return { records: [], skipped: 0 };
  }
  const records = [];
  let skipped = 0;
  for (const name of names.sort()) {
    try {
      const value = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value)) { skipped += 1; continue; }
      records.push({ id: name.replace(/\.json$/, ''), value });
    } catch {
      // REPORT: a torn / unparsable record file is counted as skipped, never fatal to the report
      skipped += 1;
    }
  }
  return { records, skipped };
}

/** Pick the first non-empty commit-ish field of a landing record (records name commits inconsistently). */
function recordCommit(value) {
  for (const key of ['commit', 'verifierTip', 'tip']) {
    const found = value && value[key];
    if (typeof found === 'string' && found) return found;
  }
  const revertOf = value && value.revertOf;
  if (revertOf && typeof revertOf === 'object' && typeof revertOf.commit === 'string' && revertOf.commit) return revertOf.commit;
  return null;
}

/** Pick a record's timestamp (`createdAt` / `at` / `requestedAt`), or '' when none is stated. */
function recordAt(value) {
  for (const key of ['createdAt', 'at', 'requestedAt']) {
    const found = value && value[key];
    if (typeof found === 'string' && found) return found;
  }
  return '';
}

/**
 * The auto-revert and fix-request records under a landing root, READ-ONLY, each keyed by the commit sha
 * it names. Auto-reverts come from `<root>/jobs/*.json` (a job whose `kind` is `revert`, naming the
 * commit it reverts); fix requests come from `<root>/fix-requests/*.json` and `<root>/main-red/*.json`
 * and keep the commit they name (`verifierTip` / `commit`). A missing dir or a torn file yields no
 * record. Nothing is ever written under the root.
 *
 * @param {string} root landing root (`lib/landing/rewake-watch.js#landingRootFor`)
 * @returns {{autoReverts:Array<{commit:string, at:string}>, fixRequests:Array<{commit:string, at:string}>, skipped:number}}
 */
function readLandingRecordsDetailed(root) {
  const base = String(root || '').trim();
  if (!base) return { autoReverts: [], fixRequests: [], skipped: 0 };
  let skipped = 0;
  const autoReverts = [];
  const jobs = readJsonDir(path.join(base, 'jobs'));
  skipped += jobs.skipped;
  for (const { value } of jobs.records) {
    if (String(value.kind || '') !== 'revert') continue;
    const commit = recordCommit(value);
    if (commit) autoReverts.push({ commit, at: recordAt(value) });
  }
  const fixRequests = [];
  for (const channel of ['fix-requests', 'main-red']) {
    const dir = readJsonDir(path.join(base, channel));
    skipped += dir.skipped;
    for (const { value } of dir.records) {
      const commit = recordCommit(value);
      if (commit) fixRequests.push({ commit, at: recordAt(value) });
    }
  }
  return { autoReverts, fixRequests, skipped };
}

/**
 * The landing root's auto-revert / fix-request records (`{commit, at}`), read-only. Thin wrapper over
 * `readLandingRecordsDetailed` that drops the skip count.
 * @param {string} root
 * @returns {{autoReverts:Array<{commit:string, at:string}>, fixRequests:Array<{commit:string, at:string}>}}
 */
function readLandingRecords(root) {
  const { autoReverts, fixRequests } = readLandingRecordsDetailed(root);
  return { autoReverts, fixRequests };
}

/** A one-line census of a landing root's escape records, for the report's `escapeSource`. */
function describeLandingRecords(root) {
  const { autoReverts, fixRequests, skipped } = readLandingRecordsDetailed(root);
  return { autoReverts: autoReverts.length, fixRequests: fixRequests.length, skipped };
}

/**
 * The landing root a `--by-work-type` run reads its escape records from: `--landing-root` when given,
 * else `<git common dir>/landing` of `--repo` as `lib/landing/rewake-watch.js#landingRootFor` resolves
 * it. Null when neither is given (the caller then falls back to each lane's own repo root).
 * @param {object} args
 * @returns {string|null}
 */
function resolveLandingRoot(args) {
  if (args && args.landingRoot) return String(args.landingRoot);
  if (args && args.repo) {
    try {
      return require('../lib/landing/rewake-watch').landingRootFor(args.repo);
    } catch (error) {
      // REPORT: without the landing resolver the records are simply absent — the report still prints
      console.warn(`[final-review-report] landing root unavailable for ${args.repo}: ${(error && error.message) || error}`);
    }
  }
  return null;
}

/** The landing root of one lane: `--landing-root`, else its own repo root (+`--repo` fallback), or null. */
function landingRootOfLane(lane, args) {
  if (args.landingRoot) return String(args.landingRoot);
  const repo = String((lane && lane.repoRoot) || args.repo || '').trim();
  if (!repo) return null;
  try {
    return require('../lib/landing/rewake-watch').landingRootFor(repo);
  } catch {
    // expected: a lane whose repo has no resolvable common dir contributes no landing records
    return null;
  }
}

/** Each lane's checkpoint reviews (counts trial-B rounds) and their confirmed catches, by ticket. */
function checkpointCounts(coreDb, ticketIds) {
  const out = new Map();
  const rowsByTicket = new Map();
  for (const row of readRows(coreDb, 'checkpoint_reviews', ['id', 'ticket_id', 'round', 'tree', 'state', 'verdict', 'requested_at'])) {
    const ticket = String(row.ticket_id);
    if (!rowsByTicket.has(ticket)) rowsByTicket.set(ticket, []);
    rowsByTicket.get(ticket).push(row);
  }
  for (const ticket of ticketIds.map(String)) {
    const rows = (rowsByTicket.get(ticket) || []).slice().sort((a, b) => (Number(a.round) || 0) - (Number(b.round) || 0));
    let catches = 0;
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      if (String(row.state) !== 'done' || String(row.verdict) !== 'request_changes') continue;
      const answered = rows.slice(index + 1).some((later) => String(later.state) === 'done'
        && String(later.verdict) === 'approve' && String(later.tree) !== String(row.tree));
      if (answered) catches += 1;
    }
    out.set(ticket, { reviews: rows.length, catches });
  }
  return out;
}

/**
 * Each lane's recorded outcome label (`program_lane_outcomes.label`), by ticket. Read TOLERANTLY: an
 * absent table (pre-migration / single-policy fixture) reads as empty, so the caller falls back to `landed`.
 * @returns {Map<string,string>}
 */
function readLaneOutcomes(coreDb) {
  const out = new Map();
  for (const row of readRows(coreDb, 'program_lane_outcomes', ['ticket_id', 'label'])) {
    out.set(String(row.ticket_id), row.label == null ? '' : String(row.label));
  }
  return out;
}

/** True when a lane's recorded outcome label means the lane is complete ("with outcome"). */
function outcomeIsComplete(label) {
  return String(label || '') === 'delivered';
}

/* ------------------------------------------------------------------ *
 * `--by-cell`: the (pair_key, cell) aggregation over program_lane_outcomes
 * ------------------------------------------------------------------ */

/** The `program_lane_outcomes` columns the CELL report reads (tolerant: a pre-v89 column reads as NULL). */
const LANE_OUTCOME_COLUMNS = Object.freeze([
  'ticket_id', 'label', 'drop_cause', 'failure_codes', 'settled', 'ended_at',
  'nature', 'risk', 'cell', 'pair_key', 'lead_role', 'takeover_trigger', 'review_rounds', 'escapes_7d',
  'cost_usd_total', 'cost_usd_strong', 'cost_usd_economy',
]);

/**
 * The in-scope ledger rows for `--by-cell`, READ-ONLY and TOLERANT: the whole `program_lane_outcomes`
 * table, narrowed by `--program` (through `program_lanes.program_id`, since the ledger row itself names
 * no program) and by `--since` (an `ended_at` floor). A missing table/column reads as empty, so a
 * pre-migration fixture never throws (nothing is ever written).
 * @param {object} coreDb a read-only handle
 * @param {{program?:?string, since?:?string}} args
 * @returns {object[]}
 */
function readLaneOutcomeRows(coreDb, args = {}) {
  let rows = readRows(coreDb, 'program_lane_outcomes', LANE_OUTCOME_COLUMNS);
  if (args.program) {
    const programByTicket = new Map(
      readRows(coreDb, 'program_lanes', ['ticket_id', 'program_id'])
        .map((row) => [String(row.ticket_id), String(row.program_id)]),
    );
    rows = rows.filter((row) => programByTicket.get(String(row.ticket_id)) === String(args.program));
  }
  if (args.since) {
    const since = String(args.since);
    rows = rows.filter((row) => row.ended_at != null && String(row.ended_at) >= since);
  }
  return rows;
}

/** Collect the whole `--by-cell` report over the (read-only) data dir. Never writes. */
function collectCells(args) {
  const dataDir = resolveDataDir(args.dataDir);
  const coreDb = openIfPresent(path.join(dataDir, 'core.db'));
  try {
    return { report: buildCellReport(readLaneOutcomeRows(coreDb, args)) };
  } finally {
    if (coreDb) { try { coreDb.close(); } catch { /* expected: closing a handle that failed to open */ } }
  }
}

/** The program reports (their `summary` is the ONLY text, and it is used solely inside detectEscapes). */
function readProgramReports(coreDb, lanes) {
  const slugByTicket = new Map(lanes.map((lane) => [String(lane.ticketId), lane.slug]));
  return readRows(coreDb, 'program_reports', ['id', 'ticket_id', 'summary', 'at']).map((row) => ({
    ticketId: String(row.ticket_id), slug: slugByTicket.get(String(row.ticket_id)) || '',
    at: String(row.at || ''), text: String(row.summary || ''),
  }));
}

/** Build the canonical lane records from core.db (read-only, tolerant). */
function buildLaneRecordsFromDb(coreDb, usageDb, args, map, repoCommits, reports) {
  const lanes = coreDb ? readLanes(coreDb, args.program) : [];
  const reviews = coreDb ? readReviews(coreDb, lanes.map((lane) => lane.ticketId)) : [];
  if (coreDb) attachFindings(coreDb, reviews);
  const reviewerSessions = reviews.map((row) => row.workerCtmSessionId).filter(Boolean);
  const leadSessions = lanes.map((lane) => lane.ctmSessionId).filter(Boolean);
  const usage = usageDb ? readUsage(usageDb, [...reviewerSessions, ...leadSessions]) : [];
  const generations = coreDb ? readGenerations(coreDb, reviewerSessions) : [];
  const landedByTicket = coreDb ? readLandedByTicket(coreDb, lanes) : {};
  const perLane = buildFinalReviewReport({ programId: args.program, lanes, reviews, usage, generations, landedByTicket });
  const statByTicket = new Map(perLane.lanes.map((row) => [row.ticket_id, row]));
  // report.js carries the per-lane REVIEW count but not its catch count (the catch count lives on totals only),
  // so the per-lane confirmed catches are recomputed here with report.js's own rule.
  const reviewsByTicket = new Map();
  for (const row of reviews) {
    const ticket = String(row.ticketId);
    if (!reviewsByTicket.has(ticket)) reviewsByTicket.set(ticket, []);
    reviewsByTicket.get(ticket).push(row);
  }
  const checkpoints = checkpointCounts(coreDb, lanes.map((lane) => lane.ticketId));
  const outcomes = coreDb ? readLaneOutcomes(coreDb) : new Map();
  // One landing-records read per distinct root (a lane's own repo, or the run-wide override).
  const landingCache = new Map();
  const landingRecordsFor = (root) => {
    if (!root) return { autoReverts: [], fixRequests: [] };
    if (!landingCache.has(root)) landingCache.set(root, readLandingRecords(root));
    return landingCache.get(root);
  };

  return lanes.map((lane) => {
    const stat = statByTicket.get(lane.ticketId);
    const checkpoint = checkpoints.get(String(lane.ticketId)) || { reviews: 0, catches: 0 };
    const landed = landedByTicket[lane.ticketId] === 'landed';
    const markerWorkType = readMarkerWorkType(lane.repoRoot);
    const workType = markerWorkType || map.bySlug[lane.slug] || '';
    const landCommits = repoCommits.length ? landCommitsForSlug(repoCommits, lane.slug) : [];
    const landing = landingRecordsFor(landingRootOfLane(lane, args));
    const escapes = ((args.repo && landCommits.length) || landing.autoReverts.length || landing.fixRequests.length)
      ? detectEscapes({
        lane: { slug: lane.slug, landCommits },
        laterCommits: repoCommits,
        reports,
        autoReverts: landing.autoReverts,
        fixRequests: landing.fixRequests,
      }).length
      : 0;
    return {
      slug: lane.slug,
      ticketId: lane.ticketId,
      workType,
      protected: map.protectedSlugs.has(String(lane.slug)),
      landed,
      hasOutcome: landed || outcomeIsComplete(outcomes.get(String(lane.ticketId))),
      reviews: (stat ? stat.rounds : 0) + checkpoint.reviews,
      realCatches: confirmedCatchesOnHeads(reviewsByTicket.get(String(lane.ticketId)) || []) + checkpoint.catches,
      escapes,
      observedDays: null,
      reviewUsd: stat ? stat.review_cost.total_usd : 0,
      escalatedOpus: Boolean(stat && stat.escalated),
    };
  });
}

/** Apply the `--work-type-map` to one raw `--lanes-json` record (a marker's own type is handled in build). */
function applyWorkTypeMap(raw, map) {
  const record = raw && typeof raw === 'object' ? { ...raw } : {};
  const slug = String(record.slug || '');
  const declared = record.workType !== undefined ? record.workType : record.work_type;
  if ((declared === undefined || declared === null || declared === '') && map.bySlug[slug]) {
    record.workType = map.bySlug[slug];
  }
  if (record.protected === undefined) record.protected = map.protectedSlugs.has(slug);
  return record;
}

/** Collect the whole `--by-work-type` report. Never writes. */
function collectWorkType(args) {
  const map = args.workTypeMap
    ? normalizeWorkTypeMap(readJsonFile(args.workTypeMap))
    : { bySlug: {}, protectedSlugs: new Set() };
  const repoCommits = args.repo ? readRepoCommits(args.repo) : [];
  const landingRoot = resolveLandingRoot(args);
  const landingSummary = landingRoot ? describeLandingRecords(landingRoot) : null;
  const commitSource = args.repo
    ? (repoCommits.length ? 'repo' : 'repo unreadable — criteria a-c skipped')
    : 'criteria a-c skipped — pass --repo';
  const recordSource = landingSummary
    ? `landing-root ${landingRoot} (${landingSummary.autoReverts} auto-revert, ${landingSummary.fixRequests} fix-request, ${landingSummary.skipped} skipped)`
    : 'landing records resolved per lane from its repo root, or pass --landing-root/--repo';
  const escapeSource = `${commitSource}; ${recordSource}`;

  let records;
  if (args.lanesJson) {
    const raw = readJsonFile(args.lanesJson);
    const list = Array.isArray(raw) ? raw : (Array.isArray(raw && raw.lanes) ? raw.lanes : []);
    records = list.map((record) => applyWorkTypeMap(record, map));
  } else {
    const dataDir = resolveDataDir(args.dataDir);
    const coreDb = openIfPresent(path.join(dataDir, 'core.db'));
    const usageDb = openIfPresent(path.join(dataDir, 'usage.db'));
    try {
      const lanes = coreDb ? readLanes(coreDb, args.program) : [];
      const reports = coreDb ? readProgramReports(coreDb, lanes) : [];
      records = buildLaneRecordsFromDb(coreDb, usageDb, args, map, repoCommits, reports);
    } finally {
      for (const handle of [coreDb, usageDb]) if (handle) { try { handle.close(); } catch { /* expected: closing a handle that failed to open */ } }
    }
  }

  const report = buildWorkTypeReport({ lanes: records });
  report.escapeSource = escapeSource;
  report.repo = args.repo ? String(args.repo) : null;
  report.workTypes = WORK_TYPE_ORDER.slice();
  return { report };
}

/* ------------------------------------------------------------------ *
 * run
 * ------------------------------------------------------------------ */

/** Collect the whole report over the (read-only) data dir. Never writes. */
function collect(args) {
  const dataDir = resolveDataDir(args.dataDir);
  const coreDb = openIfPresent(path.join(dataDir, 'core.db'));
  const usageDb = openIfPresent(path.join(dataDir, 'usage.db'));
  try {
    const lanes = coreDb ? readLanes(coreDb, args.program) : [];
    const reviews = coreDb ? readReviews(coreDb, lanes.map((lane) => lane.ticketId)) : [];
    if (coreDb) attachFindings(coreDb, reviews);
    const reviewerSessions = reviews.map((row) => row.workerCtmSessionId).filter(Boolean);
    const leadSessions = lanes.map((lane) => lane.ctmSessionId).filter(Boolean);
    const usage = usageDb ? readUsage(usageDb, [...reviewerSessions, ...leadSessions]) : [];
    const generations = coreDb ? readGenerations(coreDb, reviewerSessions) : [];
    const reviewPolicyByTicket = {};
    for (const lane of lanes) {
      const policy = readReviewPolicy(lane.repoRoot);
      if (policy) reviewPolicyByTicket[lane.ticketId] = policy;
    }
    const landedByTicket = coreDb ? readLandedByTicket(coreDb, lanes) : {};
    const report = buildFinalReviewReport({
      programId: args.program, since: args.since, lanes, reviews, usage, generations, reviewPolicyByTicket, landedByTicket,
    });
    return { report };
  } finally {
    for (const handle of [coreDb, usageDb]) if (handle) { try { handle.close(); } catch { /* expected: closing a handle that failed to open */ } }
  }
}

/**
 * The CLI entry. `out` defaults to `process.stdout` so a test can run the whole CLI in-process.
 * @param {string[]} argv
 * @param {{out?:{write:Function}, err?:{write:Function}}} [io]
 * @returns {number} the exit code (0 ok, 2 usage error, 1 unexpected failure)
 */
function main(argv, io = {}) {
  const out = io.out || process.stdout;
  const err = io.err || process.stderr;
  let args;
  try {
    args = parseArgs(argv || []);
  } catch (error) {
    if (error instanceof UsageError) { err.write(`final-review-report: ${error.message}\n${usage()}\n`); return 2; }
    throw error;
  }
  if (args.help) { out.write(`${usage()}\n`); return 0; }
  try {
    if (args.byWorkType) {
      const { report } = collectWorkType(args);
      if (args.json) out.write(`${JSON.stringify(report, null, 2)}\n`);
      else out.write(`${renderWorkTypeText(report)}\n`);
      return 0;
    }
    if (args.byCell) {
      const { report } = collectCells(args);
      if (args.json) out.write(`${JSON.stringify(report, null, 2)}\n`);
      else out.write(`${renderCellText(report)}\n`);
      return 0;
    }
    const { report } = collect(args);
    if (args.json) out.write(`${JSON.stringify(report, null, 2)}\n`);
    else out.write(`${renderText(report)}\n`);
    return 0;
  } catch (error) {
    // REPORT: an unexpected failure is reported to stderr and answered with exit 1 (never a write)
    err.write(`final-review-report: ${error && error.stack ? error.stack : error}\n`);
    return 1;
  }
}

module.exports = {
  main,
  parseArgs,
  openReadOnlyDb,
  openIfPresent,
  hasTable,
  tableColumns,
  selectColumns,
  readRows,
  readLanes,
  readReviews,
  attachFindings,
  readUsage,
  readGenerations,
  readReviewPolicy,
  readLandedByTicket,
  collect,
  collectWorkType,
  collectCells,
  readLaneOutcomeRows,
  normalizeWorkTypeMap,
  readMarkerWorkType,
  readRepoCommits,
  landCommitsForSlug,
  readJsonDir,
  readLandingRecords,
  readLandingRecordsDetailed,
  resolveLandingRoot,
  readLaneOutcomes,
  renderText,
  renderWorkTypeText,
  usage,
  UsageError,
};

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
