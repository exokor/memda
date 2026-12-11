#!/usr/bin/env node
'use strict';

// One sudo-free FSEvents delivery probe shared by the tests, the commit
// gate and the CTM monitor.
//
// The signal is what callers actually feel: does `fs.watch` deliver an event for a write on
// this host right now? Each attempt opens `fs.watch(dir, { recursive: true })`, waits
// SETTLE_MS, writes its own fixed file name `probe-<index>`, then waits up to DEADLINE_MS for
// an event naming THAT file. The verdict is `degraded` iff DEGRADED_MISSES attempts miss;
// otherwise `ok`. On a non-darwin host the verdict is `unsupported` (callers treat it as
// healthy) and no filesystem call is made at all.
//
// A replayed or stale event must not fake an "ok": FSEvents delivers events predating the
// watch, and a late delivery for attempt i would otherwise satisfy attempt i+1. Two guards:
// an event before this attempt's write (startedAt === 0) is ignored, and each attempt
// matches only `probe-<its own index>`.
//
// A healthy macOS host delivers quickly (single-digit milliseconds); a degraded host can
// deliver very late or never, and late latency alone does not separate the
// states — a miss does, so ONE miss is `degraded` (DEGRADED_MISSES = 1). Losses are silent —
// libuv hides MustScanSubDirs/UserDropped/KernelDropped — so delivery, not drop flags, is
// the health signal.
//
// One fixed dir (PROBE_DIR_DEFAULT) and a fixed, closed name set
// `probe-0..probe-<ATTEMPTS-1>` (3 names — never grows); never `mkdtemp`.
//
// Usage: `node tools/fsevents-probe.js [--json]` prints one line (`ok 12,11,13 ms` /
// `degraded 1990,-,- ms`) or the JSON object; exit 0 for ok|unsupported, 3 for degraded.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PROBE_DIR_DEFAULT = path.join(os.homedir(), '.cache', 'ctm-memda', 'fsevents-probe');
const ATTEMPTS = 3;
const SETTLE_MS = 300;
const DEADLINE_MS = 1000;
const DEGRADED_MISSES = 1;
// The name set is fixed at ATTEMPTS entries; no name is ever minted outside it.
const probeName = (index) => `probe-${index}`;

// One attempt: watch, write after settleMs, resolve write->delivery ms or null at the
// deadline. Never rejects — every failure is a miss.
function runAttempt({ dir, fsImpl, settleMs, deadlineMs, now, index }) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let watcher = null;
    let startedAt = 0;
    const done = (deliveredMs) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (watcher) {
        try {
          watcher.close();
        } catch {
          /* expected: the watcher may already be closed or invalid — closing is best effort */
        }
      }
      resolve({ deliveredMs });
    };
    const hit = () => done(now() - startedAt);
    const name = probeName(index);
    try {
      fsImpl.mkdirSync(dir, { recursive: true });
      watcher = fsImpl.watch(dir, { recursive: true }, (ev, file) => {
        // A stale/replayed event can arrive before this attempt's write (FSEvents delivers
        // events predating the watch). startedAt === 0 means "not written yet" → ignore it.
        if (file === name && startedAt !== 0) hit();
      });
      if (watcher && typeof watcher.on === 'function') watcher.on('error', () => done(null));
    } catch {
      /* expected: an fs.watch/mkdirSync failure counts as a miss for this attempt */
      done(null);
      return;
    }
    timer = setTimeout(() => {
      startedAt = now();
      try {
        fsImpl.writeFileSync(path.join(dir, name), `${process.pid}-${index}-${now()}`);
      } catch {
        /* expected: a write failure counts as a miss for this attempt */
        done(null);
        return;
      }
      timer = setTimeout(() => done(null), deadlineMs);
    }, settleMs);
  });
}

async function probeFsEvents({
  dir = PROBE_DIR_DEFAULT,
  attempts = ATTEMPTS,
  settleMs = SETTLE_MS,
  deadlineMs = DEADLINE_MS,
  platform = process.platform,
  fsImpl = fs,
  now = Date.now,
} = {}) {
  const at = now();
  if (platform !== 'darwin') {
    return { verdict: 'unsupported', attempts: [], platform, at, dir };
  }
  const observed = [];
  for (let index = 0; index < attempts; index += 1) {
    observed.push(await runAttempt({ dir, fsImpl, settleMs, deadlineMs, now, index }));
  }
  const misses = observed.filter((a) => a.deliveredMs === null).length;
  return {
    verdict: misses >= DEGRADED_MISSES ? 'degraded' : 'ok',
    attempts: observed,
    platform,
    at,
    dir,
  };
}

// The gate's INCONCLUSIVE contract: 3 means "blocked, not a test failure".
function exitCodeFor(verdict) {
  return verdict === 'degraded' ? 3 : 0;
}

function formatLine(result) {
  const latencies = result.attempts.map((a) => (a.deliveredMs === null ? '-' : a.deliveredMs));
  return latencies.length ? `${result.verdict} ${latencies.join(',')} ms` : result.verdict;
}

async function main(argv) {
  const result = await probeFsEvents();
  if (argv.includes('--json')) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else process.stdout.write(`${formatLine(result)}\n`);
  return exitCodeFor(result.verdict);
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}

// `exitCodeFor` is a superset of the export list: a test checks the exit mapping through it.
module.exports = {
  probeFsEvents, exitCodeFor, PROBE_DIR_DEFAULT, ATTEMPTS, SETTLE_MS, DEADLINE_MS, DEGRADED_MISSES,
};
