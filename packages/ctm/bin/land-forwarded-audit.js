#!/usr/bin/env node
'use strict';
// The census, as a command. The question it answers is only reachable by hand otherwise: a walk over
// `<common>/landing/jobs` — a total job count, the mirror-forwarded count, and how many forwarded jobs
// were stranded on each mirror. This
// script repeats that walk, so it can be scheduled rather than re-derived by hand, and so "is any forwarded job stranded
// here?" has one answer a human and a cron job both read.
//
// WHAT IT ASKS. A MIRROR writes one local record per hand-off, and that record carries
// `forwarded.integratorJobId` — the far side's job. A local job in a HANDED-OFF state (`forwarded` /
// `forwarding`) whose integrator job has reached a TERMINAL state has an outcome sitting on the other host
// and no reader here: that is exactly the stall this census exists to end. This script reads the local
// landing root (READ-ONLY: it opens files, writes nothing, spawns nothing but `git rev-parse`), and exits
// non-zero when it finds one.
//
// MIRROR-NESS IS DATA, NOT CONFIGURATION (the census methodology). A mirror-side record is one with
// `forwarded.integratorJobId`; an integrator-side record (what `forward.cmdImport` writes when a packet
// arrives) is one with `forwarded.originalJobId`. A root with no mirror-side record is not a mirror, so
// there is nothing for a mirror-side census to say about it: it reports "not a mirror" and exits 0 —
// which is the integrator case (0 stranded local jobs).
//
// LIMIT to know (reported, not hidden): the integrator's own record is only reachable when THIS root holds
// it, which is true of the fixture (copies of stranded records PLUS their integrator jobs)
// and of a single-box layout. On a live mirror the integrator record lives on another host, so those rows
// read `unknown` — the audit is read-only by design and never opens a transport. Titling that
// case "unknown" rather than "clean" is deliberate: silence is not a verdict.
//
//   node bin/land-forwarded-audit.js [--json] [--root <dir>]
//
// Exit codes: 0 clean (or not a mirror), 1 at least one stranded local job, 2 usage error, 3 the landing
// root could not be read at all.

const fs = require('node:fs');
const path = require('node:path');

// The canonical vocabulary and the handed-off predicate, never re-spelled. `TERMINAL_STATES`
// is what "the integrator job reached an outcome" means; `HANDED_OFF_STATES` is what "this box is still
// waiting" means.
const queue = require('../lib/landing/queue');
const state = require('../lib/landing/state');

function parseArgs(argv) {
  const opts = { json: false, root: null };
  for (let index = 2; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') { opts.json = true; continue; }
    if (arg === '--root') {
      const value = argv[index + 1];
      if (!value) throw Object.assign(new Error('--root needs a directory'), { usage: true });
      opts.root = path.resolve(value);
      index += 1;
      continue;
    }
    if (arg === '-h' || arg === '--help') { opts.help = true; continue; }
    throw Object.assign(new Error(`unknown argument: ${arg}`), { usage: true });
  }
  return opts;
}

// Every job file in the root, read defensively: a torn or contract-mismatched record is one skipped row,
// never the audit's failure. Returns `{ jobs, unreadable }` so the count of records that could not be
// parsed is reported rather than swallowed.
function readJobs(root) {
  const dir = path.join(root, 'jobs');
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    /* expected: a landing root with no job has no `jobs/` directory — an empty corpus, not an error */
    return { jobs: [], unreadable: 0 };
  }
  const jobs = [];
  let unreadable = 0;
  for (const name of names.filter((entry) => entry.endsWith('.json')).sort()) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      if (parsed && typeof parsed === 'object' && typeof parsed.id === 'string') jobs.push(parsed);
      else unreadable += 1;
    } catch (error) {
      /* REPORT: a record that will not parse is counted, not fatal — the census reports it and continues */
      unreadable += 1;
    }
  }
  return { jobs, unreadable };
}

function integratorJobIdOf(job) {
  const forwarded = job && job.forwarded;
  return forwarded && typeof forwarded.integratorJobId === 'string' && forwarded.integratorJobId ? forwarded.integratorJobId : null;
}

function originalJobIdOf(job) {
  const forwarded = job && job.forwarded;
  return forwarded && typeof forwarded.originalJobId === 'string' && forwarded.originalJobId ? forwarded.originalJobId : null;
}

function audit(root) {
  const { jobs, unreadable } = readJobs(root);
  const byId = new Map(jobs.map((job) => [job.id, job]));

  const mirrorSide = jobs.filter((job) => integratorJobIdOf(job));
  const integratorSide = jobs.filter((job) => !integratorJobIdOf(job) && originalJobIdOf(job));

  const stranded = [];
  const unknown = [];
  for (const job of mirrorSide) {
    if (!queue.HANDED_OFF_STATES.includes(job.state)) continue; // already settled here: nothing is waiting
    const integratorJobId = integratorJobIdOf(job);
    const remote = byId.get(integratorJobId) || null;
    if (!remote) {
      // The integrator's own record is not in this root (a live mirror: it lives on another box). The
      // audit is read-only and opens no transport, so this row cannot be judged — reported as unknown,
      // never silently counted clean.
      unknown.push({ jobId: job.id, state: job.state, integrator: job.forwarded.integrator || null, integratorJobId });
      continue;
    }
    if (queue.TERMINAL_STATES.includes(remote.state)) {
      stranded.push({
        jobId: job.id,
        state: job.state,
        integrator: job.forwarded.integrator || null,
        integratorJobId,
        remoteState: remote.state,
        forwardedAt: job.forwarded.at || null,
      });
    }
  }

  return {
    root,
    mirror: mirrorSide.length > 0,
    totalJobs: jobs.length,
    unreadable,
    mirrorSideJobs: mirrorSide.length,
    integratorSideJobs: integratorSide.length,
    stranded,
    unknown,
  };
}

function reportText(result) {
  if (!result.mirror) {
    return [
      `landing root: ${result.root}`,
      `not a mirror — no record here carries forwarded.integratorJobId (${result.integratorSideJobs} integrator-side record(s), ${result.totalJobs} job(s) total)`,
      '0 stranded local jobs',
    ].join('\n');
  }
  const lines = [
    `landing root: ${result.root}`,
    `mirror: ${result.mirrorSideJobs} forwarded record(s) of ${result.totalJobs} job(s)` +
      (result.unreadable ? `, ${result.unreadable} unreadable` : ''),
  ];
  if (result.stranded.length === 0) {
    lines.push('0 stranded local jobs');
  } else {
    lines.push(`${result.stranded.length} stranded local job(s) — a terminal integrator outcome no reader here has taken:`);
    for (const row of result.stranded) {
      lines.push(`  ${row.jobId}  ${row.state} -> ${row.integrator} #${row.integratorJobId} (${row.remoteState})`);
    }
  }
  if (result.unknown.length > 0) {
    lines.push(`${result.unknown.length} uncheckable here (the integrator's own record is not in this root — read it on the integrator)`);
  }
  return lines.join('\n');
}

function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${(error && error.message) || error}\n`);
    process.stderr.write('usage: land-forwarded-audit.js [--json] [--root <dir>]\n');
    return 2;
  }
  if (opts.help) {
    process.stdout.write('usage: land-forwarded-audit.js [--json] [--root <dir>]\n');
    return 0;
  }

  let root = opts.root;
  if (!root) {
    try {
      root = state.landingDir(process.cwd());
    } catch (error) {
      process.stderr.write(`land-forwarded-audit: not inside a git repository (${(error && error.message) || error}); pass --root <dir>\n`);
      return 3;
    }
  }

  let result;
  try {
    result = audit(root);
  } catch (error) {
    /* REPORT: an unreadable root is exit 3 with its reason on stderr — never a bare throw a scheduler
       would read as a clean run. */
    process.stderr.write(`land-forwarded-audit: could not read ${root}: ${(error && error.message) || error}\n`);
    return 3;
  }

  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ ...result, strandedCount: result.stranded.length }, null, 2)}\n`);
  } else {
    process.stdout.write(`${reportText(result)}\n`);
  }
  return result.stranded.length > 0 ? 1 : 0;
}

if (require.main === module) {
  process.exitCode = main(process.argv);
}

module.exports = { audit, readJobs, integratorJobIdOf, originalJobIdOf, main };
