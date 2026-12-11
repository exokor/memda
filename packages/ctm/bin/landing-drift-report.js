#!/usr/bin/env node
'use strict';

// A READ-ONLY report over
// the landing stores that already exist on disk. It writes NOTHING — no metrics rows, no job
// files, no refs — on purpose: the four facts below are already recorded, they are just not
// readable from one place.
//
//   1. orphan import refs        — every ref under `refs/landing/inbox/` no job file's `importRef`
//                                  names. The defect made visible: a refused import used to
//                                  leave its ref behind with no job.
//   2. conflict holds attempted vs escalated — `reason:"conflict"` holds carrying a write-once
//                                  `firstAttemptAt` / a job-level `conflictAttempt` versus
//                                  holds that were escalated (`hold.escalations[]` non-empty, or the
//                                  legacy `hold.escalated` set). `main_red`/`gate_failed` holds are
//                                  NOT conflict holds and are excluded (the resolver exists
//                                  and has fired almost never).
//   3. refusals by submitter locality — `event:"refused"`, `reason:"conflict_at_submit"` metric
//                                  rows, split by whether the SUBMITTER's job was forwarded
//                                  (`forwarded.from` non-empty ⇒ remote). A refusal row carries no
//                                  job id, so the join is the row's own `session`, matched against
//                                  the `session` a forwarded job records under `forwarded`.
//   4. landed-but-not-running    — the newest `ctm-boot` row in the lifecycle log is when the
//                                  running process started. A `main` tip AUTHORED after that
//                                  instant is on main but not in the running process.
//
// Stores (all under the git dir the rest of `lib/landing/` uses — `$(git rev-parse
// --git-common-dir)/landing`, so a linked worktree and the repo root resolve the same files):
//   <gitdir>/landing/jobs/*.json                 one JSON object per job
//   <gitdir>/landing/metrics/<YYYY-MM-DD>.jsonl  one JSON row per line
//   refs/landing/inbox/<from>/<jobId>            git refs (`git for-each-ref`)
//   ~/.memda/logs/ctm-lifecycle-primary.jsonl    one JSON object per line (`ctm-boot` rows)
//
// Usage: node bin/landing-drift-report.js [--json] [--cwd <dir>] [--git-dir <dir>]
//                                         [--lifecycle-log <path>] [--now <iso>]
// Exit codes: 0 = report printed (an EMPTY store is a successful run printing zeros), 1 = a store
// is unreadable, 2 = bad arguments.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { commonDir, runGitRaw, landingError } = require('../lib/landing/git');

const CONTRACT = 1;
const INBOX_REF_PREFIX = 'refs/landing/inbox/';
const DEFAULT_LIFECYCLE_LOG = path.join(os.homedir(), '.memda', 'logs', 'ctm-lifecycle-primary.jsonl');

const USAGE = 'usage: landing-drift-report.js [--json] [--cwd <dir>] [--git-dir <dir>] '
  + '[--lifecycle-log <path>] [--now <iso>]';

function parseArgs(argv) {
  const args = { json: false, cwd: process.cwd(), gitDir: '', lifecycleLog: '', now: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    const next = argv[i + 1];
    if (token === '--json') args.json = true;
    else if (token === '--cwd') {
      if (next === undefined || next.startsWith('--')) return { error: `--cwd needs a directory\n${USAGE}` };
      args.cwd = next; i += 1;
    } else if (token === '--git-dir') {
      if (next === undefined || next.startsWith('--')) return { error: `--git-dir needs a directory\n${USAGE}` };
      args.gitDir = next; i += 1;
    } else if (token === '--lifecycle-log') {
      if (next === undefined || next.startsWith('--')) return { error: `--lifecycle-log needs a path\n${USAGE}` };
      args.lifecycleLog = next; i += 1;
    } else if (token === '--now') {
      if (next === undefined || next.startsWith('--')) return { error: `--now needs an ISO timestamp\n${USAGE}` };
      args.now = next; i += 1;
    } else {
      return { error: `unknown argument: ${token}\n${USAGE}` };
    }
  }
  return args;
}

// The landing root the rest of lib/landing/ uses: `$(git rev-parse --git-common-dir)/landing`
// (lib/landing/state.js#landingDir — reproduced here because requiring state.js would pull the
// queue's mutex/writer surface into a read-only report).
function resolveLandingRoot(cwd, gitDirOverride) {
  let gitDir;
  try {
    gitDir = gitDirOverride ? path.resolve(gitDirOverride) : commonDir(cwd);
  } catch (error) {
    // RETHROW-ish: a cwd that is not a repository has no landing store to read — the caller turns
    // this into the exit-1 "unreadable store" outcome.
    throw landingError('not_a_repo', `cannot resolve the git dir for ${cwd}: ${(error && error.message) || error}`, { cwd });
  }
  return { gitDir, landingRoot: path.join(gitDir, 'landing') };
}

function readJsonDirRaw(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if (error && error.code === 'ENOENT') return { entries: [], missing: true };
    throw landingError('store_unreadable', `cannot read ${dir}: ${(error && error.message) || error}`, { dir });
  }
  const entries = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      throw landingError('store_unreadable', `cannot read ${file}: ${(error && error.message) || error}`, { file });
    }
    try {
      entries.push({ file, value: JSON.parse(text) });
    } catch (error) {
      // REPORT: one malformed job file is evidence about a store, not a reason to lose the other
      // jobs; it is counted so the report is never silently short.
      entries.push({ file, malformed: true });
    }
  }
  return { entries, missing: false };
}

function readJobs(landingRoot) {
  const { entries, missing } = readJsonDirRaw(path.join(landingRoot, 'jobs'));
  const jobs = [];
  let malformed = 0;
  for (const entry of entries) {
    if (entry.malformed || !entry.value || typeof entry.value !== 'object' || Array.isArray(entry.value)) {
      malformed += 1;
      continue;
    }
    jobs.push(entry.value);
  }
  return { jobs, malformed, missing };
}

function readMetrics(landingRoot) {
  const dir = path.join(landingRoot, 'metrics');
  let names;
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl')).sort();
  } catch (error) {
    if (error && error.code === 'ENOENT') return { rows: [], malformed: 0, missing: true };
    throw landingError('store_unreadable', `cannot read ${dir}: ${(error && error.message) || error}`, { dir });
  }
  const rows = [];
  let malformed = 0;
  for (const name of names) {
    const file = path.join(dir, name);
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      throw landingError('store_unreadable', `cannot read ${file}: ${(error && error.message) || error}`, { file });
    }
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const row = JSON.parse(trimmed);
        if (row && typeof row === 'object') rows.push(row);
      } catch (error) {
        // REPORT: a truncated tail line is normal for an append-only stream; count it rather than
        // dropping the whole day's evidence.
        malformed += 1;
      }
    }
  }
  return { rows, malformed, missing: false };
}

function listInboxRefs(cwd, gitDir) {
  const res = runGitRaw(cwd, ['--git-dir', gitDir, 'for-each-ref', '--format=%(refname)', INBOX_REF_PREFIX]);
  if (res.status !== 0) {
    throw landingError('store_unreadable', `git for-each-ref failed in ${gitDir}: ${String(res.stderr || '').trim()}`, { gitDir });
  }
  return res.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith(INBOX_REF_PREFIX));
}

function readBootRows(logPath) {
  let text;
  try {
    text = fs.readFileSync(logPath, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return { rows: [], missing: true };
    throw landingError('store_unreadable', `cannot read ${logPath}: ${(error && error.message) || error}`, { file: logPath });
  }
  const rows = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const row = JSON.parse(trimmed);
      if (row && row.event === 'ctm-boot' && typeof row.ts === 'string') rows.push(row);
    } catch (error) {
      /* expected: a partial trailing line in an append-only log is normal, and a malformed line is
         simply not a ctm-boot fact -- skipping it loses no boot evidence */
    }
  }
  return { rows, missing: false };
}

function mainTip(cwd, gitDir) {
  const res = runGitRaw(cwd, ['--git-dir', gitDir, 'log', '-1', '--format=%H %aI', 'refs/heads/main']);
  if (res.status !== 0) return null;
  const [sha, ...rest] = res.stdout.trim().split(' ');
  const iso = rest.join(' ').trim();
  if (!sha || !iso) return null;
  return { sha, authoredAt: iso };
}

// `6h04m`, `18m`, `3d02h` — the whole span rounded to the nearest minute.
function formatDuration(ms) {
  const totalMinutes = Math.max(0, Math.round(ms / 60000));
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `${days}d${String(hours).padStart(2, '0')}h`;
  if (hours > 0) return `${hours}h${String(minutes).padStart(2, '0')}m`;
  return `${minutes}m`;
}

// Fact 3's join: a refusal row names no job, so locality comes from the session the row carries —
// remote when some job on this box records that session under a non-empty `forwarded` block.
function forwardedSessions(jobs) {
  const sessions = new Set();
  for (const job of jobs) {
    const forwarded = job && typeof job.forwarded === 'object' ? job.forwarded : null;
    if (!forwarded || typeof forwarded.from !== 'string' || !forwarded.from) continue;
    if (typeof forwarded.session === 'string' && forwarded.session) sessions.add(forwarded.session);
  }
  return sessions;
}

function collectFacts({ jobs, metricRows, inboxRefs, bootRows, tip, nowMs }) {
  const importRefs = new Set();
  for (const job of jobs) {
    if (typeof job.importRef === 'string' && job.importRef) importRefs.add(job.importRef);
  }
  const orphanRefs = inboxRefs.filter((ref) => !importRefs.has(ref));

  let holds = 0;
  let attempted = 0;
  let escalated = 0;
  for (const job of jobs) {
    const hold = job && typeof job.hold === 'object' && job.hold ? job.hold : null;
    // CONFLICT holds only: the drift this report exists to expose is the conflict resolver firing
    // almost never. Counting main_red/gate_failed holds under a "conflict holds" heading
    // would dilute exactly that number.
    if (!hold || hold.reason !== 'conflict') continue;
    holds += 1;
    const firstAttempt = typeof hold.firstAttemptAt === 'string' && hold.firstAttemptAt;
    const conflictAttempt = job.conflictAttempt && typeof job.conflictAttempt === 'object';
    if (firstAttempt || conflictAttempt) attempted += 1;
    const escalations = Array.isArray(hold.escalations) ? hold.escalations : [];
    if (escalations.length > 0 || hold.escalated) escalated += 1;
  }

  const remoteSessions = forwardedSessions(jobs);
  const refusals = metricRows.filter((row) => row.event === 'refused' && row.reason === 'conflict_at_submit');
  const remote = refusals.filter((row) => typeof row.session === 'string' && remoteSessions.has(row.session)).length;

  let boot = null;
  for (const row of bootRows) {
    const ms = Date.parse(row.ts);
    if (Number.isNaN(ms)) continue;
    if (!boot || ms > boot.ms) boot = { ts: row.ts, ms };
  }
  let landed = { sha: null, duration: null, bootTs: boot ? boot.ts : null, commitTs: null };
  if (boot && tip) {
    const commitMs = Date.parse(tip.authoredAt);
    if (!Number.isNaN(commitMs)) {
      landed = {
        sha: tip.sha.slice(0, 12),
        duration: commitMs > boot.ms ? formatDuration(nowMs - commitMs) : null,
        bootTs: boot.ts,
        commitTs: new Date(commitMs).toISOString(),
      };
      if (commitMs <= boot.ms) landed = { ...landed, sha: null };
    }
  }

  return {
    contract: CONTRACT,
    generatedAt: new Date(nowMs).toISOString(),
    orphanImportRefs: { count: orphanRefs.length, refs: orphanRefs },
    conflictHolds: { attempted, escalated, total: holds },
    refusals: { total: refusals.length, remote, local: refusals.length - remote },
    landedNotRunning: landed,
  };
}

function renderText(facts, landingRoot) {
  const lines = [];
  lines.push('landing drift report (read-only, writes nothing)');
  lines.push(`landing root: ${landingRoot}`);
  lines.push(`generated:    ${facts.generatedAt}`);
  lines.push('');
  lines.push(`orphan import refs: ${facts.orphanImportRefs.count}`);
  for (const ref of facts.orphanImportRefs.refs) lines.push(`  ${ref}`);
  lines.push('');
  lines.push(`conflict holds: total=${facts.conflictHolds.total} `
    + `attempted=${facts.conflictHolds.attempted} escalated=${facts.conflictHolds.escalated}`);
  lines.push(`refusals (conflict_at_submit): total=${facts.refusals.total} `
    + `remote=${facts.refusals.remote} local=${facts.refusals.local}`);
  const landed = facts.landedNotRunning;
  lines.push(landed.sha
    ? `landed-not-running: ${landed.sha} (${landed.duration})`
    : 'landed-not-running: none');
  return `${lines.join('\n')}\n`;
}

function run(argv, out = process.stdout, err = process.stderr) {
  const args = parseArgs(argv);
  if (args.error) {
    err.write(`${args.error}\n`);
    return 2;
  }
  let facts;
  let landingRoot;
  try {
    const resolved = resolveLandingRoot(args.cwd, args.gitDir);
    landingRoot = resolved.landingRoot;
    const { jobs } = readJobs(landingRoot);
    const { rows } = readMetrics(landingRoot);
    const inboxRefs = listInboxRefs(args.cwd, resolved.gitDir);
    const { rows: bootRows } = readBootRows(args.lifecycleLog || DEFAULT_LIFECYCLE_LOG);
    const tip = mainTip(args.cwd, resolved.gitDir);
    const nowMs = args.now ? Date.parse(args.now) : Date.now();
    facts = collectFacts({
      jobs, metricRows: rows, inboxRefs, bootRows, tip,
      nowMs: Number.isNaN(nowMs) ? Date.now() : nowMs,
    });
  } catch (error) {
    // REPORT: an unreadable store is the one non-zero non-usage outcome.
    err.write(`landing-drift-report: ${(error && error.message) || error}\n`);
    return 1;
  }
  if (args.json) {
    out.write(`${JSON.stringify({ ...facts, landingRoot }, null, 2)}\n`);
  } else {
    out.write(renderText(facts, landingRoot));
  }
  return 0;
}

if (require.main === module) {
  process.exitCode = run(process.argv.slice(2));
}

module.exports = {
  main: run,
  parseArgs,
  collectFacts,
  renderText,
  formatDuration,
  resolveLandingRoot,
  DEFAULT_LIFECYCLE_LOG,
};
