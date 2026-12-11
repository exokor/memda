#!/usr/bin/env node
'use strict';
const path = require('node:path');
// A SIBLING of this file in every layout (tools/ in the source checkout, tools/ in the OSS export).
const { inspectReleaseSource } = require('./test-browser-release');
const { resolveNightlyPaths, readLastReceipt, validateNightlyReceipt } = require('./nightly-receipt');

// health.json is the running enforcement of the schedule, so the
// status CLI also reports it. The parse and the silence rule live in the scheduler
// module so the CLI and the morning briefing cannot drift apart.
const { SCHEDULER_SILENT_MS, RUNNING_SILENT_MS, readHealthSummary } = require('./nightly-schedule');

function formatAge(ageMs) {
  if (ageMs < 0) return '0m';
  const minutes = Math.floor(ageMs / 60000);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h${minutes % 60}m`;
}
/** Local HH:MM, the clock a human reads off the wall next to the deferral. */
function formatClock(ms) {
  const at = new Date(ms);
  return `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
}
function healthLine(root, now = Date.now()) {
  const { health, ageMs, silent, running, deferred } = readHealthSummary(root, now);
  // A run in flight suppresses launchd's own ticks, so it is "running", not "silent" until
  // the (longer) running ceiling is crossed.
  const scheduler = silent
    ? `silent (> ${formatAge(running ? RUNNING_SILENT_MS : SCHEDULER_SILENT_MS)} without a tick)`
    : running ? `running (gate started ${formatAge(now - running.startedAtMs)} ago)` : 'live';
  // A night the host load is holding back is neither silent nor late -- it says so, and
  // what it has been waiting on. Silence already has a louder line, so it is not repeated here.
  const waiting = deferred && !silent
    ? ` deferred (host busy: load ${deferred.load1.toFixed(1)} on ${deferred.ncpu} CPUs since ${formatClock(deferred.sinceMs)})`
    : '';
  return `[nightly-health] state=${health ? health.state : 'missing'} age=${ageMs === null ? 'unknown' : formatAge(ageMs)} scheduler ${scheduler}${waiting}`;
}

try {
  const args = process.argv.slice(2);
  if (args.length > 2 || args.some(arg => arg.startsWith('-')) || (args[0] && !path.isAbsolute(args[0]))) throw new Error('usage: nightly-receipt-status.js [<absolute-receipt-path> [<expected-commit>]]');
  const repoRoot = path.resolve(__dirname, '..');
  // The checkout's cleanliness is a freshness input, never a reason to hide the
  // receipt. The nightly itself runs in its own throwaway worktree (tools/nightly-gate.sh:70),
  // so a dirty main checkout -- the normal state of the tree the morning check happens in --
  // leaves the last receipt readable. Report that receipt and say plainly that freshness
  // against this checkout was not judged, instead of claiming the verdict is missing.
  let source = null;
  let dirtyError = null;
  try { source = inspectReleaseSource({ repoRoot }); }
  catch (error) {
    if (!/requires a clean source worktree/.test(error.message)) throw error;   // anything else: the catch below, unchanged
    dirtyError = error;
  }
  // The dirty path ends by skipping the freshness judgement rather than by returning: this file
  // is also compiled as a vm.Script (tests-integration/browser-release-operator-artifacts.test.js),
  // where a top-level `return` is a SyntaxError.
  if (dirtyError) {
    const paths = resolveNightlyPaths({ repoRoot });
    const last = readLastReceipt(paths, args[0]);
    console.log(`[nightly-receipt] unjudged verdict=${last.receipt?.verdict || 'missing'} head=${last.receipt?.headOid || 'unknown'} `
      + `evidence=${last.receiptPath || 'missing'} errors=${[dirtyError.message, ...last.errors].join('; ')} `
      + '(freshness against this checkout not judged)');
    console.log(healthLine(paths.root));
    // The reason the freshness could not be judged is a diagnostic, and a non-zero exit keeps
    // speaking on stderr where the existing callers (and this file's own test) look for it.
    console.error(`[nightly-receipt] ${dirtyError.message}`);
    process.exitCode = 1;   // still non-zero: freshness unproven
  } else {
    if (args[1] && args[1] !== source.headOid) throw new Error('expected commit does not match the actual checkout');
    const paths = resolveNightlyPaths({ repoRoot });
    const result = validateNightlyReceipt({ paths, receiptPath: args[0], expectedHeadOid: source.headOid, expectedSourceTree: source.sourceTree, expectedToolchain: source });
    console.log(`[nightly-receipt] ${result.ok ? 'fresh' : 'stale'} verdict=${result.receipt?.verdict || 'missing'} head=${source.headOid} evidence=${result.receiptPath || 'missing'} errors=${result.errors.join('; ') || 'none'}`);
    console.log(healthLine(paths.root));
    process.exitCode = result.ok ? 0 : 1;
  }
} catch (error) {
  console.error(`[nightly-receipt] stale verdict=missing head=unknown evidence=missing errors=${error.message}`);
  // Scheduler health is reported even when the receipt line failed (dirty worktree,
  // unreadable store): the schedule's silence is exactly what no receipt would hide.
  try { console.log(healthLine(resolveNightlyPaths({ repoRoot: path.resolve(__dirname, '..') }).root)); }
  catch { /* expected: the nightly store is unreachable, so scheduler health is unknown here */ }
  process.exitCode = 1;
}
