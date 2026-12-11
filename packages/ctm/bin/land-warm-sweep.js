#!/usr/bin/env node
'use strict';
// ONE landing warm sweep pass, in its OWN process.
//
// WHY. A warm pass is synchronous graph work — `warm.sweepOnce -> plan -> cacheGraphFor ->
// loadOrBuildGraph -> expandLogicalReadEdges` (an acorn parse plus a body hash per selected file) —
// that can run long enough to exhaust the V8 heap. `queue-holds.js` never awaits the
// warm pass, but un-awaited SYNCHRONOUS work still blocks the event loop, so a pass in the runner's
// own process freezes its lease heartbeat and stalls landing. This process is that pass: the runner
// only spawns it and reads its stdout, so
// nothing measured here can hold the runner's loop, and the graph cache it builds dies with it.
//
// INPUTS: one JSON payload as argv[2] — `{ root, cwd, workdir }`. Nothing else crosses the process
// boundary: the landing config is RE-LOADED here from the worktree (`loadTargetLandingConfig(cwd)`) and
// every dep is rebuilt from its `lib/landing/*` source, because no function can be serialized.
// OUTPUTS: `progress` lines on stdout, one per line, plus the job records `warm.sweepOnce` already
// writes through `queue` (`writeWarm`). Exit 0 once the pass AND any warm RUN it started have settled.
//
// This file is a CHILD entry, never the CLI: it must not require `bin/land.js`.
//
//   node bin/land-warm-sweep.js '{"root":"…/landing","cwd":"…/repo","workdir":"…/repo"}'

const git = require('../lib/landing/git');
const train = require('../lib/landing/train');
const { loadTargetLandingConfig } = require('../lib/landing/config');
const submit = require('../lib/landing/submit');
const mergeFirst = require('../lib/landing/merge-first');
const warm = require('../lib/landing/warm');

function messageOf(error) {
  return error && error.message ? error.message : String(error);
}

// `warm.sweepOnce` already words its own lines (`warm: job <id> skipped (…)`); they leave verbatim,
// one per line, and the runner prefixes them.
function progress(line) {
  process.stdout.write(`${line}\n`);
}

// The one payload shape. `cwd` is the repository the config is read from and `workdir` the directory
// git runs in; the runner passes both, and each falls back to the other so a one-directory caller
// stays valid.
function payloadOf(argv) {
  const raw = argv[2];
  if (!raw) throw new Error('usage: land-warm-sweep.js <json {root, cwd, workdir}>');
  const args = JSON.parse(raw);
  if (!args || typeof args.root !== 'string' || !args.root) throw new Error('land-warm-sweep: a non-empty "root" is required');
  const cwd = typeof args.cwd === 'string' && args.cwd ? args.cwd : args.root;
  const workdir = typeof args.workdir === 'string' && args.workdir ? args.workdir : cwd;
  return { root: args.root, cwd, workdir };
}

// The SAME deps literal `bin/land.js#sweepConflictPreviews` hands `warm.sweep` in the runner, rebuilt
// from the lib modules that own each function. `branchRef` has no exported lib home (`bin/land.js`'s
// own one-liner and `lib/landing/submit.js`'s unexported twin are both `refs/heads/<name>`);
// `train.targetRef` IS that function, so it is used rather than copied.
function depsOf(progressFn) {
  return {
    revParseOrNull: git.revParseOrNull,
    branchRef: train.targetRef,
    mergeTree: git.mergeTree,
    pathCoverage: submit.pathCoverage,
    progress: progressFn,
    // The admission's OWN lint producer — the record this writes is the record admission
    // will read back, tree × chainDigest.
    mergedTreeLints: mergeFirst.mergedTreeLints,
  };
}

async function main(argv) {
  const { root, cwd, workdir } = payloadOf(argv);
  const config = loadTargetLandingConfig(cwd);
  // The runner stops this pass by SIGTERMing its process GROUP (a hand-off, or the drain loop's
  // `finally`). `abortRun` is the runner's one abort entry point: it aborts the warm RUN and the
  // warm lint together. Leaving only after the run has settled is what keeps "no exit leaves a live
  // warm child" true.
  process.on('SIGTERM', () => {
    warm.abortRun();
    warm.runSettled().then(() => process.exit(0));
  });
  await warm.sweepOnce({ root, cwd }, workdir, config, depsOf(progress));
  // `sweepOnce` starts the warm RUN un-awaited (a run must never delay the sweep), so the process
  // stays until that run — and every gate child it owns — has settled or been aborted.
  await warm.runSettled();
}

main(process.argv).catch((error) => {
  /* REPORT: an unexpected failure is ONE line for the runner (which turns it into one progress line),
     never a stack trace on stdout — the job records `sweepOnce` wrote before it failed still stand. */
  progress(`sweep failed (${messageOf(error)})`);
  process.exitCode = 1;
});
