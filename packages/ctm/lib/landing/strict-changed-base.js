'use strict';
// The STRICT base a
// verifier run hands the gate as `--changed-base`.
//
// The problem this answers, in one line: the verifier plans main against
// `refs/landing/validated/<target>` (V), so on a fence that keeps holding, `changes` is EVERY
// commit since V -- every test file -- and every one of them is marked `changedTest`
// (no rerun forgiveness). One first-attempt flake anywhere in that window is a hard FAIL, the fence
// holds, V ages further, and the strict window grows: a ratchet. The strict window must be what THIS
// run newly sees, which is the tip of the PREVIOUS verify that RAN THE GATE.
//
// Domain: one verifier run over `(base, tip)`. The strict base S is `prev` -- the `tip` of the NEWEST
// `{event:'verify'}` metrics row for the run's target whose verdict is PASS or FAIL -- when ALL of
// the following holds:
//
//   * `prev` comes from a row that records a run whose gate actually ran. The writers of
//     `event:'verify'` (every one of them, via `queue.recordVerifyMetric`) are:
//       - `merge-first.js#runVerifier` PASS      (`fence:'advance'`)           -- GATED;
//       - `merge-first.js#runVerifier` FAIL/flaky (`fence` = the hold decision, e.g. `'hold'`,
//         `'advance_no_new'`, `'advance_flaky'`, `'advance_published_debt'`)   -- GATED;
//       - `merge-first.js#acceptCachedPass` PASS (`fence:'advance_cached'`)    -- no gate of its own,
//         but the tree it advances onto is one a gate already PASSed (the verdict cache), so the
//         tests under it are gated evidence and it is accepted explicitly;
//       - `verifier-hold-probe.js#holdBeforeGate` FAIL (`fence:'hold_probe'`)  -- NOT GATED: the probe
//         skips the full gate and replays only the identities an earlier run already named. A test
//         edited between the last gated run and this tip never ran at all, so this tip would excuse
//         it from its one strict run. It is excluded (`no_gated_verify`).
//     Any row whose verdict is neither PASS nor FAIL (INCONCLUSIVE) is not a completed gate either.
//   * `prev` is a 40/64-hex sha that resolves to a commit;
//   * `prev` is not the tip being verified (`same_tip`);
//   * `prev` is an ancestor of the tip (`not_ancestor_of_tip` -- a row from a run whose plan base was
//     not V, or from a rewound target, is not on this window's path);
//   * the plan base is an ancestor of `prev` (`before_plan_base` -- keeps S inside the window the
//     plan is measuring instead of widening it).
//
// Otherwise S = base: today's behaviour, byte for byte (nothing here is behind a flag, and
// with no gated row the gate passes no `--changed-base` at all).
//
// Nothing in this module reads or writes the fence, the verdict cache, the proofs or the flake
// ledger. It is one read of the metrics stream and three ancestry questions. The read is the SHARED
// metrics reader (`stats.readMetrics`, the one `base-red.js` subtracts main's debt with) -- there is
// no second jsonl parser here -- and it is ASYNC (`fs.promises`), so this module adds no synchronous
// fs or child-process call (bin/main-thread-lint.js); `strictChangedBase` is therefore async and its
// one caller awaits it. The row walk is newest-first and stops at the first eligible row, so it looks
// at the newest rows only.
//
// Never throws. A read error or a git failure is reported (console.warn -- the silent-catch rule's
// REPORT disposition) and answered with the plan base, never with a guess: a strict window the
// repository cannot prove is not a strict window. `reason` is then one of
// `no_gated_verify` | `unresolvable` | `same_tip` | `not_ancestor_of_tip` | `before_plan_base`
// (`unresolvable` also covers a failed read/git call), and `null` on the happy path.
//
// The two git helpers are the ones merge-first.js already uses (lib/landing/git.js), imported here
// rather than re-implemented; they are injectable so a unit test can pin each fallback without
// building a broken repository. `cwd` is the directory the ancestry questions run in (the verifier's
// workdir), `root` is the landing root the metrics stream lives under, `target` is the landing
// target whose rows are evidence (another target's rows are ignored).

const git = require('./git');
const stats = require('./stats');

const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
// The WHOLE chosen row travels back with
// the answer (additive; every existing caller reads `.base`/`.reason` only). `lib/landing/chained-plan-base.js`
// needs the row's own identities to build the chained plan's include list, and the rule is that there is exactly
// ONE metrics reader -- so the row that named `prev` is handed over rather than looked up a second time.
//
// A row that records a completed gate: only these two verdicts are "the gate ran and said something".
const GATED_VERDICTS = new Set(['PASS', 'FAIL']);
// The ONE non-gated writer of `event:'verify'` (see the header): the hold probe replays identities and
// returns before the gate. Kept as a named set so a future non-gated writer has one place to land.
const NON_GATED_FENCES = new Set(['hold_probe']);

// The default reader: the shared metrics stream, parsed by `stats.readMetrics` (async, `fs.promises`),
// handed back as its oldest-first row array. Never a second parser and never a sync read.
async function readVerifyRows(root) {
  const { rows } = await stats.readMetrics(root);
  return rows;
}

// The newest GATED verify ROW for `target`, or null when the stream holds none. `rows` is oldest-first
// (`stats.readMetrics` sorts by `at`), so the walk starts at the end and returns on the FIRST eligible
// row: an older gated run is never allowed to outrank a newer one.
function newestGatedRow(rows, target) {
  if (!Array.isArray(rows) || !target) return null;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (!row || row.event !== 'verify') continue;
    if (row.target !== target) continue;
    if (!GATED_VERDICTS.has(row.verdict)) continue;
    if (NON_GATED_FENCES.has(row.fence)) continue;
    if (typeof row.tip !== 'string' || !row.tip) continue;
    return row;
  }
  return null;
}

/**
 * The strict base S for one verifier run.
 *
 * @param {{cwd: string, root: string, base: string, tip: string, target: string,
 *          readVerifyRows?: Function, isAncestor?: Function, revParseOrNull?: Function}} o
 *        `readVerifyRows(root)` answers the metrics rows (default `stats.readMetrics(root).rows`);
 *        `isAncestor`/`revParseOrNull` default to lib/landing/git.js.
 * @returns {Promise<{base: string, source: 'previous_verify'|'plan_base', prev: string|null, row: object|null, reason: string|null}>}
 *   `row` is the metrics row `prev` came from (the chained plan base reads its identities),
 *   or null on every fallback.
 */
async function strictChangedBase({
  cwd,
  root,
  base,
  tip,
  target,
  readVerifyRows: readRows = readVerifyRows,
  isAncestor = git.isAncestor,
  revParseOrNull = git.revParseOrNull,
} = {}) {
  const planBase = (reason) => ({ base, source: 'plan_base', prev: null, row: null, reason });
  try {
    // No landing root or no target is "no rows to read", not a read failure: the answer is the plan
    // base and nothing is reported (a missing `target` is a caller that never had rows to match).
    const rows = root && target ? await readRows(root) : [];
    const chosen = newestGatedRow(rows, target);
    if (!chosen) return planBase('no_gated_verify');
    const prev = chosen.tip;
    if (!SHA_RE.test(prev)) return planBase('unresolvable');
    const resolved = revParseOrNull(cwd, `${prev}^{commit}`);
    if (!resolved) return planBase('unresolvable');
    if (resolved === tip) return planBase('same_tip');
    if (!isAncestor(cwd, resolved, tip)) return planBase('not_ancestor_of_tip');
    if (!isAncestor(cwd, base, resolved)) return planBase('before_plan_base');
    return { base: resolved, source: 'previous_verify', prev: resolved, row: chosen, reason: null };
  } catch (error) {
    /* REPORT: an unreadable metrics stream or a failing git child is "no provable strict window",
       never a throw out of the verifier's job path and never a silently narrowed window */
    console.warn(`[strict-changed-base] falling back to the plan base: ${error && error.message ? error.message : error}`);
    return planBase('unresolvable');
  }
}

module.exports = { strictChangedBase };
