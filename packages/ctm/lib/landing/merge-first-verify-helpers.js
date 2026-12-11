'use strict';
// Self-contained helpers of `merge-first.js`'s verifier, moved here verbatim because that file is at
// its 1500-line cap (`lint/file-size.config.json` `maxFileLines`). Behaviour is unchanged: these are
// the same functions `merge-first.js` carried, and the ONLY caller is `verifierTick` there.
//
// This module requires no `lib/landing` module that requires `merge-first.js` back — `./queue`,
// `./queue-read-models` (a leaf: `./lease` + `./fence-status`) and `./state` are all one-way — so it
// adds no dependency cycle (dependency-lint `cycleScope: lib/**`).

const path = require('path');

const queue = require('./queue');
// The PURE half of the queue-depth sample (how many jobs are open, how old the oldest is).
// A leaf module — it requires only `./lease` and `./fence-status` — so there is no cycle back here.
const readModels = require('./queue-read-models');
const state = require('./state');

// The queue-depth SAMPLE. `land status` shows the depth NOW, and nothing recorded what it
// was, so "is the queue growing?" could not be asked of the store. One row per QUEUE_DEPTH_INTERVAL_MS at
// most is appended on the runner tick (`verifierTick` — the drain loop's own beat, NOT a timer —
// no new timers may be added), copying `drift-brake.recordDriftBrake`'s row shape and its stamp-file idiom, so the
// tick's cadence does not decide the sample rate. The row carries the open-job count AND the oldest open
// job's age, which is what makes `oldestOpenAgeSeconds` a READ instead of a re-derivation from
// job files whose ages have moved on since.
//
// The row is appended BEFORE the stamp, deliberately (drift-brake's own order): a process that dies
// between the two writes writes one row twice rather than never. Losing the stamp is therefore harmless
// (the next tick just samples again); it can never lose a sample.
//
// NEVER throws, and that is load-bearing rather than incidental — see the `listJobs` note below.
const QUEUE_DEPTH_INTERVAL_MS = 300000;
const QUEUE_DEPTH_STAMP_FILE = 'queue-depth.json';

function sampleQueueDepth(root, now = Date.now()) {
  if (!root) return null;
  const stampPath = path.join(root, QUEUE_DEPTH_STAMP_FILE);
  const stamp = state.readJsonSafe(stampPath);
  if (stamp && Number.isFinite(stamp.at) && now - stamp.at < QUEUE_DEPTH_INTERVAL_MS) return null;
  let row;
  try {
    // `listJobs` is INSIDE this try on purpose. It reads every `jobs/*.json` through
    // `state.assertContract`, which THROWS on a record written by another contract version, and this
    // runs on the drain loop's own beat (`verifierTick`) with no catch above it — an unguarded throw
    // here would end the integrator process instead of losing one depth sample.
    const sample = readModels.queueDepthSample(queue.listJobs(root), { now });
    row = {
      contract: 2, // the EVENT_CONTRACT literal every event row carries (see drift-brake.js)
      event: 'queue_depth',
      open: sample.open,
      oldestOpenAgeSeconds: sample.oldestOpenAgeSeconds,
      at: new Date(now).toISOString(),
    };
    queue.appendMetric(root, row);
    state.writeJsonAtomic(stampPath, { at: now, open: row.open, oldestOpenAgeSeconds: row.oldestOpenAgeSeconds });
  } catch (error) {
    /* REPORT: a sample is evidence about the queue, never a verdict about a run — an unreadable job
       record, an unwritable root or a torn stamp each lose one sample and the next tick tries again */
    return null;
  }
  return row;
}

module.exports = {
  sampleQueueDepth,
};
