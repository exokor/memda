'use strict';
// C7b — automatic culprit bisect for an UNATTRIBUTABLE, UNCODED, NON-LINT phase red.
//
// THE GAP. `land verify` can gate main at one commit while `tools/test-gate.sh` FAILS on a PHASE that
// carries no `[failure-code] X` line, no reader claims, over a validated..tip window spanning more than
// one first-parent commit. `never-block.js#decide` step 2 requires
// `!unattributable.length`, so the settle writes a row and takes NO action: nothing can quarantine a
// phase (there is no ledger row for a phase) and nothing can name a single commit to revert. The red is
// reported as a fix request and main stays red until a session hand-fixes it.
// The rule that main must always be green makes that a
// defect, not a policy.
//
// THE FIX. For EXACTLY that red — an unattributable, uncoded, non-lint `phase` identity over a range
// that is longer than one commit — bisect ONLY that phase over the first-parent commits of `base..tip`,
// name the FIRST failing commit, and hand it to the EXISTING single-commit auto-revert
// (`auto-revert.js#buildRevert` + `enqueueRevert`, exactly as `never-block-settle.js#executeDecision`'s
// revert arm calls them). When no single commit can be named (the phase passes at the tip, fails at
// validated, or disagrees with itself) the sweep falls back to `fix_forward` and leaves a `never_block`
// row naming the residual — the same remedy the settle already reaches for, now with the bisect's own
// evidence attached.
//
// WHERE IT RUNS. NEVER inside `settle`: settle is a synchronous await in the verifier cycle and a
// bisect costs minutes of gate time. `settle` only MARKS the red (`bisect:{state:'pending',...}` on its
// own `never_block` row, no probe), and this module's `sweepPhaseBisects` rides the runner's once-per-run
// ADVISORY reconcile pass (`batch-reconcile.js#sweepBlockedContained`), beside the held-revert fallback
// and the superseded-fixer sweep — the same "advisory, never aborts the run, never throws" contract.
//
// TWO HALVES, like `never-block.js`/`never-block-settle.js`:
//   * `planNext`/`decide` are PURE — commits, results and a clock-free verdict in, one object out — so
//     the search is a table test (`tests/landing-phase-bisect.test.js`).
//   * `sweepPhaseBisects` is the side-effecting half: it reads `never_block` metric rows, runs probes
//     through an INJECTED `deps.runPhase`, and writes one outcome row per red.

const path = require('node:path');
const queue = require('./queue');
const stats = require('./stats');
const train = require('./train');
const autoRevert = require('./auto-revert');
const failureIdentity = require('./failure-identity');
const { runGitRaw, commonDir } = require('./git');
const { shortSha } = require('./fence-status');

// The stable identifiers a reader (and a metrics consumer) matches on.
const DEFAULT_ACTOR = 'phase-bisect';
const PENDING_STATE = 'pending';
const CULPRIT_STATE = 'culprit';
const RESIDUAL_STATE = 'residual';

// The two `reason` values this sweep writes on a `never_block` row — the ONE spelling of each, so a
// reader can tell a bisect-written row from any other never-block action.
const CULPRIT_REASON = 'bisect_culprit';
const RESIDUAL_REASON = 'bisect_residual';

// The bound on ONE sweep's candidates (advisory pass — a requirement, not an optimisation). The caller
// (`batch-reconcile.js`) passes `min(limit, 3)`; this is the fallback when it is called directly.
const DEFAULT_LIMIT = 3;

// WHY a red produced no culprit. Every one is a terminal, honest answer — never "the search gave up":
//   not_reproduced      the phase PASSES at the tip probe (main is green for it now — nothing to bisect)
//   fails_at_validated  the phase FAILS at the validated base — the red predates the whole range
//   non_monotonic       the confirm re-run of the candidate DISAGREED (a flake, not a culprit)
//   budget              the range/run/deadline bound was spent before a single commit was named
//   unrunnable          a probe could not run at all (the gate refused `--only-phase`, or exec failed)
//   single_commit       the range is one commit or shorter — there is nothing to halve
const RESIDUAL_REASONS = Object.freeze({
  NOT_REPRODUCED: 'not_reproduced',
  FAILS_AT_VALIDATED: 'fails_at_validated',
  NON_MONOTONIC: 'non_monotonic',
  BUDGET: 'budget',
  UNRUNNABLE: 'unrunnable',
  SINGLE_COMMIT: 'single_commit',
});

// WHY a candidate was NOT probed at all this pass — "read it and left it alone": none is a settlement.
const SKIP_REASON = Object.freeze({
  OFF: 'bisect-off',            // LAND_PHASE_BISECT=0
  RESOLVED: 'already_resolved', // a later culprit/residual row already named this red's outcome
  STALE: 'stale',               // the tip moved past this red and a later verify PASSed
});

// The `LAND_*` knobs (read PER CALL, the pattern `held-revert-fallback.js`/`conflict-escalate.js`
// established). `LAND_*`, not `CTM_*`/`MEMDA_*`, so `tools/flag-lint.js` does not own them and they are
// not registered in `lib/env-flags.js`.
const KNOB_ENABLED = 'LAND_PHASE_BISECT';                 // '0' disables the whole sweep
const KNOB_MAX_COMMITS = 'LAND_PHASE_BISECT_MAX_COMMITS'; // a longer first-parent range → residual `budget`
const KNOB_MAX_RUNS = 'LAND_PHASE_BISECT_MAX_RUNS';       // probes per red (tip + search + confirm)
const KNOB_DEADLINE_MS = 'LAND_PHASE_BISECT_MS';          // per-red wall deadline in ms
const DEFAULT_MAX_COMMITS = 32;
const DEFAULT_MAX_RUNS = 8;
const DEFAULT_DEADLINE_MS = 2400000; // 40 min

/** A finite non-negative integer wins; anything else (blank, unparseable, negative) falls back. */
function readKnob(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) return fallback;
  return value;
}

function phaseBisectEnabled() {
  return readKnob(process.env[KNOB_ENABLED], 1) !== 0;
}
function phaseBisectMaxCommits() {
  return readKnob(process.env[KNOB_MAX_COMMITS], DEFAULT_MAX_COMMITS);
}
function phaseBisectMaxRuns() {
  return readKnob(process.env[KNOB_MAX_RUNS], DEFAULT_MAX_RUNS);
}
function phaseBisectDeadlineMs() {
  return readKnob(process.env[KNOB_DEADLINE_MS], DEFAULT_DEADLINE_MS);
}

// ── the PURE core ────────────────────────────────────────────────────────────────────────────────
//
// `commits` is the ordered first-parent chain `base..tip`, OLDEST first: index 0 is the first commit
// after validated, index n-1 is the tip. The whole search assumes `validated` (the base) PASSES and the
// tip FAILS; both assumptions are themselves probed (the tip first, the base only when index 0 is the
// candidate), so a wrong premise is a RESIDUAL, never a false culprit.
//
// `results` is the ordered probe log: `{sha, ok, confirm?, validated?}`. A result with `confirm:true` is
// the one rerun of the candidate that guards a flake; a result with `validated:true` is the base probe.
// Both are IGNORED by the window (they refine the verdict, never the bisection).

// Replay the PRIMARY probe log into the search window `(lo, hi]`: `commits[lo]` is known green (or
// `lo === -1`, i.e. `validated`), `commits[hi]` is known red (the tip until a probe says otherwise).
function replayWindow(commits, results) {
  let lo = -1;
  let hi = commits.length - 1;
  for (const entry of Array.isArray(results) ? results : []) {
    if (!entry || entry.confirm || entry.validated) continue;
    const index = commits.indexOf(entry.sha);
    if (index < 0) continue;
    if (entry.ok === true) {
      if (index > lo) lo = index;
    } else if (index < hi) {
      hi = index;
    }
  }
  return { lo, hi };
}

/**
 * The next commit the binary search would probe, or `null` when the window is already tight (the caller
 * then reads `decide`). Halves `(lo, hi]` at the midpoint, assuming `validated` green and the tip red —
 * a batch of `n` commits costs ⌈log₂n⌉ probes, never `n`.
 *
 * @param {{commits: string[], results: object[]}} input
 * @returns {{sha: string, index: number}|null}
 */
function planNext({ commits, results } = {}) {
  const list = Array.isArray(commits) ? commits : [];
  if (list.length <= 1) return null;
  const { lo, hi } = replayWindow(list, results);
  if (hi - lo <= 1) return null;
  const mid = lo + Math.floor((hi - lo) / 2);
  return { sha: list[mid], index: mid };
}

/**
 * The verdict so far. ONE object, one of:
 *   {kind:'culprit',  commit, index}   the first commit that turns the phase red
 *   {kind:'residual', reason}          no single commit can be named (see RESIDUAL_REASONS)
 *   {kind:'pending',  next}            the sweep must run `next` and call `decide` again
 *
 * A culprit is named ONLY when commit C FAILS, the commit before it (`commits[index-1]`, or `validated`
 * for index 0) is known GREEN, and a CONFIRM rerun of C fails again — one rerun guards a flake. A
 * disagreement between C's first probe and its confirm is `non_monotonic`, never a culprit.
 *
 * @param {{commits: string[], results: object[], validatedOk?: (boolean|null), tipOk?: (boolean|null)}} input
 *   `tipOk` is "the phase is OK (green) at the tip"; `validatedOk` is the same at the base. `null` means
 *   "not probed yet" and produces a `pending` probe for it.
 * @returns {{kind: string, commit?: string, index?: number, reason?: string, next?: object}}
 */
function decide({ commits, results, validatedOk = null, tipOk = null } = {}) {
  const list = Array.isArray(commits) ? commits : [];
  const log = Array.isArray(results) ? results : [];
  if (list.length === 0) return { kind: 'residual', reason: RESIDUAL_REASONS.UNRUNNABLE };
  if (list.length === 1) return { kind: 'residual', reason: RESIDUAL_REASONS.SINGLE_COMMIT };

  // Probe the tip first: if the phase is green there, the red is not this range's to explain.
  if (tipOk === null) {
    return { kind: 'pending', next: { sha: list[list.length - 1], index: list.length - 1, tip: true } };
  }
  if (tipOk === true) return { kind: 'residual', reason: RESIDUAL_REASONS.NOT_REPRODUCED };
  if (validatedOk === false) return { kind: 'residual', reason: RESIDUAL_REASONS.FAILS_AT_VALIDATED };

  const { lo, hi } = replayWindow(list, log);
  if (hi - lo === 1) {
    const sha = list[hi];
    // The predecessor is `commits[lo]` (already known green) — EXCEPT at index 0, where it is the
    // validated base, which must be probed before this commit can be blamed.
    if (lo === -1 && validatedOk === null) {
      return { kind: 'pending', next: { base: true, sha: list[0], index: 0 } };
    }
    const primary = log.find((entry) => entry && !entry.confirm && !entry.validated && entry.sha === sha) || null;
    if (!primary) return { kind: 'pending', next: { sha, index: hi } };
    const confirm = log.find((entry) => entry && entry.confirm && entry.sha === sha) || null;
    if (!confirm) return { kind: 'pending', next: { sha, index: hi, confirm: true } };
    if ((primary.ok === true) !== (confirm.ok === true)) {
      return { kind: 'residual', reason: RESIDUAL_REASONS.NON_MONOTONIC };
    }
    if (primary.ok !== true) return { kind: 'culprit', commit: sha, index: hi };
    // Both probes green: the tip was assumed red, so the window is inconsistent with its own premise —
    // report it as "not reproduced" rather than blame a green commit.
    return { kind: 'residual', reason: RESIDUAL_REASONS.NOT_REPRODUCED };
  }
  const next = planNext({ commits: list, results: log });
  if (next) return { kind: 'pending', next };
  return { kind: 'residual', reason: RESIDUAL_REASONS.BUDGET };
}

// ── the side-effecting half ──────────────────────────────────────────────────────────────────────

// The pending reds on the store: `never_block` rows this build marked `bisect:{state:'pending',...}`, one
// per (identityKey, tip). `at` is the row's own stamp, used only for ordering.
function pendingRows(rows) {
  const out = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || row.event !== 'never_block' || !row.bisect || typeof row.bisect !== 'object') continue;
    if (row.bisect.state !== PENDING_STATE) continue;
    if (typeof row.bisect.identityKey !== 'string' || !row.bisect.identityKey) continue;
    out.push(row);
  }
  return out;
}

// The keys (`<identityKey>\u0000<tip>`) already given an OUTCOME row (a culprit or a residual). Idempotency:
// a red whose outcome is on the store is never probed a second time.
function resolvedKeys(rows) {
  const out = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || row.event !== 'never_block' || !row.bisect || typeof row.bisect !== 'object') continue;
    if (row.bisect.state !== CULPRIT_STATE && row.bisect.state !== RESIDUAL_STATE) continue;
    if (typeof row.bisect.identityKey !== 'string') continue;
    out.add(`${row.bisect.identityKey}\u0000${row.bisect.tip || ''}`);
  }
  return out;
}

// Is this red historical? The tip moved PAST the row's own tip AND a later `verify` row already recorded
// a PASS at the newest tip — main is green now, so nothing is reverted for a red that no longer exists.
function isStale(rows, row, targetTip) {
  const redTip = row.bisect && row.bisect.tip;
  if (!targetTip || !redTip || targetTip === redTip) return false;
  const rowAt = typeof row.at === 'string' ? Date.parse(row.at) : NaN;
  for (const entry of Array.isArray(rows) ? rows : []) {
    if (!entry || entry.event !== 'verify' || entry.verdict !== 'PASS') continue;
    if (entry.tip !== targetTip) continue;
    const at = typeof entry.at === 'string' ? Date.parse(entry.at) : NaN;
    if (Number.isFinite(rowAt) && Number.isFinite(at) && at <= rowAt) continue;
    return true;
  }
  return false;
}

// The first-parent commits `base..tip`, oldest first — the `git rev-list --first-parent --reverse` that
// `fence.js#landedChain` uses. Read here (never required from `fence.js`) so this module stays a leaf the
// dependency run never has to learn about.
function landedChain(workdir, base, tip) {
  const res = runGitRaw(workdir, ['rev-list', '--first-parent', '--reverse', `${base}..${tip}`]);
  if (res.status !== 0) return [];
  return String(res.stdout || '').split('\n').map((line) => line.trim()).filter(Boolean);
}

// Single-quote a shell word — `sh -c` runs the probe command, so every path and the phase name are
// quoted rather than trusted.
function shellWord(value) {
  return `'${String(value === undefined || value === null ? '' : value).replace(/'/g, `'\\''`)}'`;
}

// The gate's own usage line for an unrecognised flag (`tools/test-gate.sh`'s `*)` arm). `--only-phase` is
// added by a SEPARATE change; until it lands, the gate exits non-zero on the flag and this is how the
// probe says "not runnable" instead of "the phase is red".
const GATE_USAGE_RE = /usage:\s*tools\/test-gate\.sh/;

function isGateUsageError(result) {
  if (!result || result.status === 0) return false;
  const text = `${result.stderr || ''}\n${result.stdout || ''}`;
  return GATE_USAGE_RE.test(text);
}

// The ONE probe command: the gate, alone for this phase, over the commit checked out in the scratch
// worktree, with the phase's own plan base (the parent) so the selection judges exactly this commit.
function probeCommand(repoDir, phase, parent) {
  const bin = path.join(repoDir, 'bin');
  return [
    shellWord(process.execPath),
    shellWord(path.join(bin, 'with-test-slots.js')),
    '--phase', shellWord(phase),
    '--',
    shellWord(path.join(bin, 'test-gate.sh')), // executable; no raw shell literal (platform-seam-lint)
    '--only-phase', shellWord(phase),
    '--commit',
    '--plan-base', shellWord(parent),
  ].join(' ');
}

// The real launcher: `train.runShell` is the brokered, ALREADY-ledgered child-process site, so this
// module adds no new native-launch call site (`bin/main-thread-lint.js`).
function defaultExec(command, { cwd, timeoutMs } = {}) {
  return train.runShell(command, { cwd, timeoutMs });
}

/**
 * The DEFAULT probe: mint a scratch worktree at `commit` under the train root, run the gate for `phase`
 * alone, and ALWAYS remove the worktree in `finally` (the pattern `culprit.js` uses). The worktree's own
 * `bin/` is what makes the gate measure the PROBED commit rather than the runner's checkout.
 *
 * A gate that refuses `--only-phase` (an unknown-flag usage error) is `{ok:false, unrunnable:true}` — it
 * says nothing about the phase. A launch that THROWS propagates after the `finally` has removed the
 * worktree, so a broken exec never leaks a directory.
 *
 * @param {{phase: string, commit: string, parent: string, repo: string, exec?: Function, timeoutMs?: number}} input
 * @returns {Promise<{ok: boolean, status?: number|null, unrunnable?: boolean, detail?: string}>}
 */
async function defaultRunPhase({ phase, commit, parent, repo, exec, timeoutMs } = {}) {
  const dir = path.join(train.trainsRoot(repo, commonDir(repo)).dir, `land-bisect-${shortSha(commit)}`);
  const run = typeof exec === 'function' ? exec : defaultExec;
  try {
    // Fix C: reap a `land-bisect-*` left behind by a probe that crashed between its own `worktree add`
    // and its `finally` BEFORE this probe's add — the sequence `culprit.js` follows. `addTrainWorktree`
    // calls `prepareTrainDir` itself, so this is belt-and-braces: it names the reap explicitly and keeps
    // it ahead of the add even if that internal guard ever changes.
    train.prepareTrainDir(repo, dir);
    train.addTrainWorktree(repo, dir, commit, `bisect-${shortSha(commit)}`);
    const result = await run(probeCommand(dir, phase, parent), { cwd: dir, timeoutMs });
    if (isGateUsageError(result)) {
      return { ok: false, status: result.status || null, unrunnable: true, detail: 'only_phase_unsupported' };
    }
    // A probe that timed out, was aborted or killed by a signal (status null) says nothing about the
    // phase: counting it as a FAIL could blame an innocent commit, so it is unrunnable.
    if (!result || result.timedOut || result.aborted || result.status === null || result.status === undefined) {
      return { ok: false, status: null, unrunnable: true, detail: 'probe_incomplete' };
    }
    return { ok: Boolean(result) && result.status === 0, status: (result && result.status) || null };
  } finally {
    try {
      train.removeTrainWorktree(repo, dir);
    } catch (error) {
      /* REPORT: a scratch worktree that cannot be removed is left for the next probe's `prepareTrainDir`
         to reap — nothing about the verdict depends on this call succeeding, and no throw may escape */
      process.stderr.write(`[phase-bisect] worktree cleanup failed for ${dir}: ${(error && error.message) || error}\n`);
    }
  }
}

// The injection seam: a caller may pass some, all, or none of the writers; every missing one defaults to
// the real module (`held-revert-fallback.js#resolveDeps` is the pattern).
function resolveDeps(deps) {
  const d = deps && typeof deps === 'object' ? deps : {};
  return {
    buildRevert: typeof d.buildRevert === 'function' ? d.buildRevert : autoRevert.buildRevert,
    enqueueRevert: typeof d.enqueueRevert === 'function' ? d.enqueueRevert : autoRevert.enqueueRevert,
    appendMetric: typeof d.appendMetric === 'function' ? d.appendMetric : queue.appendMetric,
  };
}

// The metric rows, or `[]` when the store cannot be read — an unreadable store is "nothing to bisect",
// never a throw out of the sweep (REPORT disposition).
async function safeRows(listMetrics, root) {
  try {
    const rows = await listMetrics(root);
    return Array.isArray(rows) ? rows : [];
  } catch (error) {
    /* REPORT: an unreadable metrics store means no bisect claim this pass — the next sweep re-reads it */
    process.stderr.write(`[phase-bisect] could not read metrics in ${root}: ${(error && error.message) || error}\n`);
    return [];
  }
}

async function defaultListMetrics(root) {
  const report = await stats.readMetrics(root);
  return (report && Array.isArray(report.rows) ? report.rows : []);
}

// The identity objects a revert names, read back out of the persisted identityKey (`kind\0phase\0key`).
// A key this build did not mint contributes nothing (the identity set is never guessed at).
function identitiesOfKey(identityKey) {
  const parsed = failureIdentity.parseIdentityKey(identityKey);
  if (!parsed) return [];
  return [{ kind: parsed.kind, phase: parsed.phase || '', key: parsed.key }];
}

/**
 * C7b: the PHASE BISECT SWEEP. For every `never_block` row this build marked `bisect:{state:'pending'}`
 * and never gave an outcome, bisect that ONE non-lint phase over the first-parent commits of
 * `bisect.base..bisect.tip` through the injected `deps.runPhase`, then:
 *   * `culprit` — call `auto-revert.js#buildRevert` + `enqueueRevert` (the never-block revert arm's own
 *     two calls) and write `{action:'revert', reason:'bisect_culprit', bisect:{state:'culprit',...}}`;
 *   * `residual` — write `{action:'fix_forward', reason:'bisect_residual', bisect:{state:'residual',...}}`.
 *
 * ADVISORY and NEVER THROWS: an unreadable store, an unreadable chain or a failed probe rides a
 * `skipped` row (or a `console`-free REPORT on stderr) and the run continues. IDEMPOTENT: an outcome row
 * for the same `identityKey`+`tip` makes a second pass a no-op. `LAND_PHASE_BISECT=0` disables it.
 *
 * @param {{root: string, cwd: string, target?: string, targetTip?: string, listMetrics?: Function,
 *          now?: number, deps?: object, limit?: number}} input
 * @returns {Promise<{culprits: object[], residuals: object[], skipped: object[], scanned: number}>}
 */
async function sweepPhaseBisects({
  root, cwd, target, targetTip, listMetrics, now, deps, limit = DEFAULT_LIMIT,
} = {}) {
  const d = resolveDeps(deps);
  const readRows = typeof listMetrics === 'function' ? listMetrics : (typeof deps === 'object' && deps && typeof deps.listMetrics === 'function' ? deps.listMetrics : defaultListMetrics);
  const workdir = typeof cwd === 'string' && cwd ? cwd : null;
  const tipNow = typeof targetTip === 'string' && targetTip ? targetTip : null;
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const cap = Number.isSafeInteger(limit) && limit > 0 ? limit : DEFAULT_LIMIT;

  const culprits = [];
  const residuals = [];
  const skipped = [];

  if (!phaseBisectEnabled()) return { culprits, residuals, skipped, scanned: 0 };

  const rows = await safeRows(readRows, root);
  const done = resolvedKeys(rows);
  const seen = new Set();
  const candidates = [];
  for (const row of pendingRows(rows)) {
    const key = `${row.bisect.identityKey}\u0000${row.bisect.tip || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (done.has(key)) {
      skipped.push({ identityKey: row.bisect.identityKey, tip: row.bisect.tip || null, reason: SKIP_REASON.RESOLVED });
      continue;
    }
    if (isStale(rows, row, tipNow)) {
      skipped.push({ identityKey: row.bisect.identityKey, tip: row.bisect.tip || null, reason: SKIP_REASON.STALE });
      continue;
    }
    candidates.push(row);
    if (candidates.length >= cap) break;
  }

  const runPhase = typeof (deps && deps.runPhase) === 'function'
    ? deps.runPhase
    : (args) => defaultRunPhase({ ...args, repo: workdir, exec: deps && deps.exec, timeoutMs: phaseBisectDeadlineMs() });

  for (const row of candidates) {
    const identityKey = row.bisect.identityKey;
    const phase = row.bisect.phase || '';
    const base = row.bisect.base;
    const tip = row.bisect.tip;
    const started = Date.now();
    try {
      const commits = landedChain(workdir, base, tip);
      /* eslint-disable no-await-in-loop -- one red at a time: each probe is a gate run */
      const outcome = await runSearch({
        commits, base, phase, runPhase, started,
        maxCommits: phaseBisectMaxCommits(),
        maxRuns: phaseBisectMaxRuns(),
        deadlineMs: phaseBisectDeadlineMs(),
      });
      /* eslint-enable no-await-in-loop */
      const seconds = Number(((Date.now() - started) / 1000).toFixed(3));
      if (outcome.kind === 'culprit') {
        const job = await applyCulprit({ d, root, workdir, target, tip, identityKey, commit: outcome.commit, row });
        culprits.push({ identityKey, phase, tip, commit: outcome.commit, job });
        appendRow(d, root, {
          target: row.target, verifierTip: tip, base,
          action: 'revert', reason: CULPRIT_REASON,
          bisect: { state: CULPRIT_STATE, phase, identityKey, tip, commit: outcome.commit, runs: outcome.runs, seconds },
        });
      } else {
        residuals.push({ identityKey, phase, tip, reason: outcome.reason });
        appendRow(d, root, {
          target: row.target, verifierTip: tip, base,
          action: 'fix_forward', reason: RESIDUAL_REASON,
          bisect: {
            state: RESIDUAL_STATE, phase, identityKey, tip, reason: outcome.reason,
            runs: outcome.runs || 0, seconds, results: outcome.results || [],
          },
        });
      }
    } catch (error) {
      /* REPORT: a probe that could not run at all is a residual, never a throw out of the advisory pass */
      residuals.push({ identityKey, phase, tip, reason: RESIDUAL_REASONS.UNRUNNABLE });
      appendRow(d, root, {
        target: row.target, verifierTip: tip, base,
        action: 'fix_forward', reason: RESIDUAL_REASON,
        bisect: {
          state: RESIDUAL_STATE, phase, identityKey, tip, reason: RESIDUAL_REASONS.UNRUNNABLE,
          detail: (error && (error.code || error.message)) || String(error),
        },
      });
    }
  }

  return { culprits, residuals, skipped, scanned: candidates.length };
}

/**
 * The search itself: probe the tip, halve the window through `decide`/`planNext`, confirm the candidate
 * once, and stop at the range/run/deadline bound. Returns the `decide` verdict plus its probe log and
 * run count. The clock is the ONE thing this reads that the pure core does not.
 */
async function runSearch({ commits, base, phase, runPhase, started, maxCommits, maxRuns, deadlineMs }) {
  const results = [];
  let runs = 0;
  let tipOk = null;
  let validatedOk = null;

  if (commits.length > maxCommits) return { kind: 'residual', reason: RESIDUAL_REASONS.BUDGET, results, runs };
  if (commits.length <= 1) return decide({ commits, results, validatedOk, tipOk });

  // The predecessor of commits[0] is the validated base itself (the range is base..tip, base excluded).
  const parentOf = (index) => (index <= 0 ? base : commits[index - 1]);
  const probe = async (sha, parent, extra) => {
    runs += 1;
    const out = await runPhase({ phase, commit: sha, parent, ...(extra || {}) });
    const ok = Boolean(out) && out.ok === true;
    results.push({ sha, parent, ok, ...(extra || {}) });
    return { ok, unrunnable: Boolean(out) && out.unrunnable === true };
  };

  for (;;) {
    if (runs >= maxRuns) return { kind: 'residual', reason: RESIDUAL_REASONS.BUDGET, results, runs };
    if (Number.isFinite(deadlineMs) && Date.now() - started > deadlineMs) {
      return { kind: 'residual', reason: RESIDUAL_REASONS.BUDGET, results, runs };
    }
    const verdict = decide({ commits, results, validatedOk, tipOk });
    if (verdict.kind !== 'pending') return { ...verdict, results, runs };
    const next = verdict.next;
    // eslint-disable-next-line no-await-in-loop -- the probe's outcome decides the next midpoint
    const probed = next.base
      ? await probe(base, `${base}^`, { validated: true })
      : await probe(next.sha, parentOf(next.index), next.confirm ? { confirm: true } : null);
    if (probed.unrunnable) return { kind: 'residual', reason: RESIDUAL_REASONS.UNRUNNABLE, results, runs };
    if (next.base) validatedOk = probed.ok;
    else if (next.tip) tipOk = probed.ok;
  }
}

/**
 * The culprit half: the EXISTING single-commit auto-revert, called exactly as
 * `never-block-settle.js#executeDecision`'s revert arm calls it — `buildRevert` and then `enqueueRevert`.
 * A refused build (`revert_conflict` / `revert_exists` / `ledger_only`) throws a coded error the caller
 * turns into a residual, so a refused revert is recorded honestly rather than reported as a revert.
 */
async function applyCulprit({ d, root, workdir, target, tip, identityKey, commit, row }) {
  const identities = identitiesOfKey(identityKey);
  // A bisected commit carries no queue job of its own (the red was never a job), so a synthetic culprit
  // record is built from the pending row: the settle's `culpritJobId` when it named one, else `null`, and
  // the commit in the title. `buildRevertRecord` reads exactly these four fields.
  const culpritJob = {
    id: (row && row.culpritJobId) || null,
    title: `phase red at ${shortSha(commit)}`,
    repo: target || null,
    tip: commit,
  };
  const builtRevert = await d.buildRevert(workdir, { commit, tip, jobId: culpritJob.id, identities });
  if (!builtRevert || builtRevert.ok !== true) {
    const reason = (builtRevert && builtRevert.reason) || 'revert_refused';
    const error = new Error(`revert refused (${reason})`);
    error.code = reason;
    throw error;
  }
  const record = d.enqueueRevert(root, workdir, {
    culpritJob, revert: builtRevert, identities, verifierTip: tip, culpritCommit: commit,
  });
  return (record && record.id) || null;
}

// One `never_block` row per outcome. Best-effort (REPORT): the outcome itself is the record.
function appendRow(d, root, entry) {
  try {
    d.appendMetric(root, { event: 'never_block', actor: DEFAULT_ACTOR, ...entry, at: queue.nowIso() });
  } catch (error) {
    /* REPORT: a metrics write that could not run never un-does the outcome — the revert is already queued */
    process.stderr.write(`[phase-bisect] metric write failed: ${(error && error.message) || error}\n`);
  }
}

module.exports = {
  DEFAULT_ACTOR,
  DEFAULT_LIMIT,
  PENDING_STATE,
  CULPRIT_STATE,
  RESIDUAL_STATE,
  CULPRIT_REASON,
  RESIDUAL_REASON,
  RESIDUAL_REASONS,
  SKIP_REASON,
  KNOB_ENABLED,
  KNOB_MAX_COMMITS,
  KNOB_MAX_RUNS,
  KNOB_DEADLINE_MS,
  DEFAULT_MAX_COMMITS,
  DEFAULT_MAX_RUNS,
  DEFAULT_DEADLINE_MS,
  readKnob,
  phaseBisectEnabled,
  phaseBisectMaxCommits,
  phaseBisectMaxRuns,
  phaseBisectDeadlineMs,
  planNext,
  decide,
  landedChain,
  defaultRunPhase,
  sweepPhaseBisects,
};
