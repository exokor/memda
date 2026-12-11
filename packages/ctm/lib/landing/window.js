'use strict';
// The adaptive batch window.
//
// The window is how many runnable queued jobs one gate is asked to cover. It is Zuul's rule: +1 on a
// batch PASS (up to `landing.batch.max`), halve on a batch FAIL (never below 1). A window of 1 is
// exactly the serial queue that existed before this change, so a repository that never writes the
// file keeps today's behaviour.
//
// State lives at `<landing-dir>/window.json` — the same directory, the same atomic writer and the
// same `contract` stamp as every other file the queue owns (`state.js`). Nothing here reads git,
// spawns a process or knows about jobs: it is one integer and one transition.

const path = require('path');

const { boolFlag } = require('../env-flags');
const state = require('./state');

const DEFAULT_SIZE = 1;
const FILE = 'window.json';

function windowFile(root) {
  return path.join(root, FILE);
}

function normalize(raw) {
  if (!raw || typeof raw !== 'object') return DEFAULT_SIZE;
  // Strictly a number: a `"8"` written by hand is a malformed window, and the safe reading of a
  // malformed window is the serial one.
  if (typeof raw.size !== 'number' || !Number.isInteger(raw.size) || raw.size < 1) return DEFAULT_SIZE;
  return raw.size;
}

// The recorded verdict of the last batch, or `null` when nothing was recorded yet (an absent,
// unreadable or malformed file, or a file written before this field existed). Anything that is not
// exactly `'PASS'`/`'FAIL'` reads as "never recorded" — an unknown verdict is NOT a pass, so the fill
// branch below treats it as "recorded" only when it can read one, and `null` is the permissive case
// (a repository that has never gated keeps today's behaviour).
function normalizeVerdict(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return raw.lastVerdict === 'PASS' || raw.lastVerdict === 'FAIL' ? raw.lastVerdict : null;
}

// `{ size }`, defaulting to `{ size: 1 }` when the file is absent, unreadable or malformed — an
// unknown window is the conservative one (today's serial behaviour), never a silent batch of eight.
// The shape is UNCHANGED (every existing reader and test keeps its contract); the verdict
// that moved it is read through `readWindowVerdict`.
function readWindow(root) {
  return { size: normalize(state.readJsonSafe(windowFile(root))) };
}

// The verdict that produced the persisted window — `'PASS'`, `'FAIL'`, or
// `null` when nothing was recorded (an absent/unreadable/malformed file, or one written before this
// field existed). `effectiveWindow`'s fill branch reads it; a value that is neither token reads as
// "never recorded", which is the permissive case (a repository that has never gated is unaffected).
function readWindowVerdict(root) {
  return normalizeVerdict(state.readJsonSafe(windowFile(root)));
}

// The transition, read-modify-write inside the queue's mutex (the runner is the only writer, but
// the file lives beside every other piece of shared state and gets the same protection). `max` is the
// ceiling (`landing.batch.max`, ≥ 1): a PASS never grows past it and a FAIL never shrinks below 1.
//
// The file also records WHICH verdict moved it (`lastVerdict`), because the NEXT
// train's width depends on it — `effectiveWindow` only fills to the backlog after a PASS. The RETURN
// shape is unchanged (`{ size, before }`): the extra key is on disk, read back by `readWindowVerdict`.
function bumpWindow(root, verdict, max) {
  const ceiling = Number.isInteger(max) && max >= 1 ? max : DEFAULT_SIZE;
  const recorded = verdict === 'PASS' ? 'PASS' : 'FAIL';
  return state.withMutex(root, () => {
    const before = readWindow(root).size;
    const size = recorded === 'PASS' ? Math.min(before + 1, ceiling) : Math.max(Math.floor(before / 2), 1);
    state.writeJsonAtomic(windowFile(root), { contract: state.CONTRACT, size, lastVerdict: recorded });
    return { size, before };
  });
}

// The window the
// NEXT train is allowed to cover is not just the persisted counter — a backlog of runnable jobs is
// filled up to `max`, so a runnable backlog is gated in one train, not as 1, 2, 3… over several.
//
// PURE: no fs, no git, no state — the caller passes the persisted counter, the ceiling and the
// runnable count it already read. Every numeric input is clamped to an integer ≥ 1 (a malformed
// value reads as the serial 1, the same tolerance `normalize` gives a malformed window file).
function clampPositiveInt(value) {
  return Number.isInteger(value) && value >= 1 ? value : DEFAULT_SIZE;
}

// Fill only engages with company: a single runnable job is always the persisted window (a lone job
// lands alone), so `runnableCount >= 2` gates the fill and the persisted counter stays the floor.
// `fill` defaults to boolFlag('LAND_FILL_WINDOW', true); an explicit `false` (or
// LAND_FILL_WINDOW=0) restores the earlier clamp, `min(persisted, max)`.
//
// The fill ALSO requires that the last batch PASSed. `bumpWindow` halves on a
// FAIL, and filling straight back to the backlog threw that shrink away on the very next train — the
// file could sit at 2 while every train was drawn many wide. `lastVerdict` is the verdict
// `bumpWindow` persisted; `null`/absent (no verdict recorded yet — a fresh repository, or a file an
// older binary wrote) keeps the earlier behaviour, so nothing that never gated changes.
//
// `kStar` is the measured-optimum ceiling and is NOT computed here except by the two pure
// functions below, which are the arithmetic half and read no state. It defaults to `max`, so
// the fill's ceiling is `min(max, kStar ?? max)`.
function effectiveWindow({
  persisted,
  max,
  runnableCount,
  lastVerdict = null,
  kStar = null,
  fill = boolFlag('LAND_FILL_WINDOW', true),
  fillAfterPass = boolFlag('LAND_FILL_AFTER_PASS', true),
}) {
  const maxCeiling = clampPositiveInt(max);
  const ceiling = kStar === null || kStar === undefined
    ? maxCeiling
    : Math.min(maxCeiling, clampPositiveInt(kStar));
  const base = clampPositiveInt(persisted);
  const runnable = clampPositiveInt(runnableCount);
  const verdictAllowsFill = !fillAfterPass || lastVerdict === null || lastVerdict === undefined || lastVerdict === 'PASS';
  if (fill && verdictAllowsFill && runnable >= 2) return Math.min(ceiling, Math.max(base, runnable));
  return Math.min(base, ceiling);
}

// Throughput arithmetic:
// how wide the next train SHOULD be, from the measured member failure rate rather than from a guess.
//
// With independent per-member failure probability p, the
// expected number of gate runs to land or reject a batch of k under recursive halving is
//
//   E(1) = 1
//   E(k) = 1 + E(⌊k/2⌋) + E(⌈k/2⌉) − 2·(1−p)^k ,  for k ≥ 2
//
// (the `− 2(1−p)^k` term is the two all-good halves a halving never has to run). `k*` is the argmin of
// E(k)/k over k ∈ [1, max], ties broken toward the SMALLER k. For illustrative p ≈ 0.15 and p ≈ 0.26,
// k* ≈ 4 and k* ≈ 2 respectively; a test checks both against a table computed
// independently inside the test, never against this file's own recursion.
//
// PURE and bounded: the recursion is memoised PER CALL (E(k) is defined by recursing on both halves,
// so the naive evaluation is exponential), and the caller supplies both the rate and the ceiling. A k
// below 1 reads as the serial 1, the same tolerance `clampPositiveInt` gives every other input.
function expectedRuns(k, p) {
  const ceiling = Number.isInteger(k) && k >= 1 ? k : DEFAULT_SIZE;
  const memo = new Map([[1, 1]]);
  const runs = (n) => {
    const seen = memo.get(n);
    if (seen !== undefined) return seen;
    const value = 1 + runs(Math.floor(n / 2)) + runs(Math.ceil(n / 2)) - 2 * ((1 - p) ** n);
    memo.set(n, value);
    return value;
  };
  return runs(ceiling);
}

// The ceiling the runner hands `effectiveWindow`, clamped to `[1, max]`.
//
// `p = 0` and an unreadable p (out of [0,1], NaN, null, not a number) both read as `max`. At p = 0
// every k costs the same single run (E(k)/k = 1/k), so the widest batch is genuinely optimal; a rate
// we cannot read at all must never move the window by accident, so it stays the earlier ceiling.
function kStar(p, max) {
  const ceiling = clampPositiveInt(max);
  if (typeof p !== 'number' || !Number.isFinite(p) || p <= 0 || p > 1) return ceiling;
  let best = ceiling;
  let bestCost = Infinity;
  for (let k = 1; k <= ceiling; k += 1) {
    const cost = expectedRuns(k, p) / k;
    // Strictly smaller: an exact tie keeps the SMALLER k (the loop runs upward) — the tie rule.
    if (cost < bestCost) {
      bestCost = cost;
      best = k;
    }
  }
  return best;
}

module.exports = {
  DEFAULT_SIZE,
  windowFile,
  readWindow,
  readWindowVerdict,
  bumpWindow,
  effectiveWindow,
  expectedRuns,
  kStar,
};
