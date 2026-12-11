'use strict';
// `land verify [--target <t>] [--repo <dir>] [--json]` — ONE bounded,
// explicit operator act that re-runs the FULL configured landing gate for the CURRENT target tip,
// records the observation through the ordinary verifier path (`mergeFirst.verifyOnce` →
// `runVerifier` → `noteFenceObservation`), and prints the outcome. It is NOT a timer, NOT a retry
// loop, and it does not self-throttle: a repeat invocation with no new commit runs again.
//
// WHY THE RUNNER LEASE IS THE BUSY SIGNAL. `verifier.running` is a per-PROCESS flag inside
// `merge-first.js`, and the landing runner is a DIFFERENT process, so it cannot answer "is a verifier
// run in flight on this box?" for `land verify`. The one lock both processes already share is the
// per-repository RUNNER LEASE (`lib/landing/lease.js` → `landing/runner/lease/owner.json`): it is
// claimed by `land run`/`cmdRun`, it is held for the whole drain AND while that runner's verifier is
// in flight (`mergeFirst.verifierInFlight` is exactly why the runner keeps it), and its liveness test
// (`lease.isDead`) already rejects a crashed runner by pid + heartbeat + command line. So the verb:
//   * refuses `busy` while a LIVE holder owns the lease (a runner that may be gating this very tip);
//   * claims the lease itself for the duration of its ONE run, so a second `land verify` — or a
//     runner starting mid-run — can never spawn a second gate for the same tip.
// Nothing here publishes: `deps.afterValidated` is not supplied, so a PASS advances the fence
// (`refs/landing/validated/<target>`, the publish authority) and pushes nothing.
//
// The process-level helpers (`progress`/`emit*`, `context`) are handed over ONCE by `bin/land.js`
// through `configure()`, exactly as `sync-cli.js`/`resolve-cli.js` do — this module owns no git
// plumbing of its own.
//
// THE BOUNDED RE-RUN VERB.
//
//   land verify --tip <sha> --identity <key>[,<key>...] [--timeout-ms <n>] [--json] [--advance]
//
// A single bounded run for the current tip (above) can only ever answer "is the tip green?" — the
// operator asking about a NAMED identity set at a NAMED tip had no verb at all, and the only way to
// re-prove a held identity was to let the runner cycle (`verifier-hold-probe.js:13-14` — the replay is
// "reachable only from inside a verifier run"). When the fence is holding and the runner is idle, a
// human's only unstick was waiting. This verb is that escape hatch: it replays the NAMED identities at
// the NAMED tip, in THIS process, bounded, and never touches the fence unless `--advance` is asked for.
//
// The execution primitive is NOT re-implemented: every identity goes through
// `verifier-tip-rerun.js#rerunIdentityAtTip` — the same bounded, per-identity runner the hold probe
// uses (`verifier-hold-probe.js` calls it as `deps.rerun`). Identities run ONE AT A TIME, and unlike
// the probe the verb MEASURES EVERY NAMED IDENTITY — no early exit — because an operator asking about N
// identities wants all N answers, not the first red one.
//
// The ONE budget is `--timeout-ms` (the whole-verb wall clock), defaulting to the probe's own
// `LAND_VERIFY_PROBE_TOTAL_S` through `probeTotalMs()` — no second flag and no second number is
// invented. An identity the budget did not reach is reported `unprobed` and is NEVER called passing or
// failing. The bound is threaded to each replay as the remaining budget, so a single identity
// can never overrun the verb's whole-verb wall clock.

const path = require('path');

const { revParseOrNull } = require('./git');
const { loadTargetLandingConfig } = require('./config');
const train = require('./train');
const lease = require('./lease');
const mergeFirst = require('./merge-first');
const forward = require('./forward');
const failureIdentity = require('./failure-identity');
const verifierTipRerun = require('./verifier-tip-rerun');
const verifierClaim = require('./verifier-claim');
const { probeTotalMs } = require('./verifier-hold-probe');
const { shortSha } = require('./fence-status');

// Injected by bin/land.js at load time (see the `verifyCli.configure({...})` call there).
let progress = () => {};
let emitJsonOrLine = () => {};
let context = null;
let CONTRACT = 1;

function configure(deps = {}) {
  if (deps.progress) progress = deps.progress;
  if (deps.emitJsonOrLine) emitJsonOrLine = deps.emitJsonOrLine;
  if (deps.context) context = deps.context;
  if (deps.CONTRACT !== undefined) CONTRACT = deps.CONTRACT;
}

// The tip is already the validated one — nothing to re-check, and no gate is spawned.
// A live runner holds the lease, so the verb will not race it. Both are the same "run did not happen"
// shape: `ok` says whether the caller got what it asked for.
function payloadFor(ok, reason, extra = {}) {
  return { contract: CONTRACT, ok, reason, ...extra };
}

// A canonical identity key is `kind\0phase\0field` — the NUL separator a terminal cannot print. The
// display spelling is `fence-status.js:119`'s (NUL -> `:`), reused here for prose only; the VALUE the
// parser reads is always the raw key.
function displayKey(key) {
  return String(key === undefined || key === null ? '' : key).replace(/\u0000/g, ':');
}

// The identity values the operator named, as a flat list of raw keys. The CLI surface is a single
// comma-separated string — `--identity <key>[,<key>...]` — because that is this codebase's multi-value
// convention (`--radar-for`'s idiom; `parseArgs` keeps only the LAST value of a repeated flag, so a
// repeatable form is not offered). The array branch is DEFENSIVE only: a caller driving this exported
// helper directly may pass a list, and that is not a CLI surface. Pure.
function identityValues(raw) {
  if (raw === undefined || raw === null) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  const out = [];
  for (const entry of list) {
    for (const part of String(entry).split(',')) {
      if (part !== '') out.push(part);
    }
  }
  return out;
}

// The whole-verb wall-clock bound, in ms. `--timeout-ms` wins; absent, the probe's own
// `probeTotalMs()` (`LAND_VERIFY_PROBE_TOTAL_S`, default 1800 s) — the same number, never a second one.
// A caller-supplied value that is not a positive finite number is `null` ("no valid bound"), which the
// verb refuses by name rather than silently substituting a number the operator did not ask for. Pure.
function replayBudgetMs(opts) {
  const raw = opts.values['timeout-ms'];
  if (raw === undefined || raw === null || raw === '') return probeTotalMs();
  const ms = Number(raw);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

// The human line, in the shape the other verbs use: what happened, on which target, and the one thing
// a reader needs next.
function humanLine(payload) {
  const target = payload.target || 'main';
  const tip = shortSha(payload.tip) || '?';
  // The same refusal `land verify` makes while another LIVE process holds the verifier claim.
  if (payload.reason === 'foreign_verifier') {
    const holder = payload.holder || {};
    return `verify: refused (foreign_verifier) — another live process holds the verifier claim`
      + `${holder.pid ? ` (pid ${holder.pid}${holder.tip ? `, tip ${shortSha(holder.tip)}` : ''})` : ''}; retry when it is idle`;
  }
  // A replay prints ONE line per identity — `<key>\tPASS|FAIL|INCONCLUSIVE|UNPROBED\t<seconds>`
  // — then a summary. The per-identity rows come first so a reader sees WHICH identity answered.
  if (Array.isArray(payload.results)) {
    const rows = payload.results.map((row) => `${displayKey(row.key)}\t${String(row.outcome).toUpperCase()}\t${row.seconds}`);
    const summary = payload.ok
      ? `verify: replayed ${payload.results.length} identity(ies) at ${shortSha(payload.tip)} — every identity passed${payload.advanced ? ` (advanced ${payload.target})` : ''}`
      : `verify: replayed ${payload.results.length} identity(ies) at ${shortSha(payload.tip)} — `
        + `${payload.failed.length} failed, ${payload.inconclusive.length} inconclusive, ${payload.unprobed.length} unprobed`;
    return [...rows, summary].join('\n');
  }
  if (payload.reason === 'busy') {
    const holder = payload.holder || {};
    return `verify: busy — the landing runner holds the lease${holder.pid ? ` (pid ${holder.pid}${holder.jobId ? `, job ${holder.jobId}` : ''})` : ''}; retry when it is idle`;
  }
  if (payload.reason === 'already_validated') {
    return `verify: ${target} is already validated at ${tip} (nothing to re-check)`;
  }
  if (payload.reason === 'fence_off') {
    return `verify: ${target} is not fenced on this box (merge-first is off) — nothing to re-check`;
  }
  if (!payload.ok) {
    return `verify: refused (${payload.reason})${payload.message ? ` — ${payload.message}` : ''}`;
  }
  const moved = payload.advanced ? `advanced ${target} to ${tip}` : `held ${target} at ${shortSha(payload.validated) || tip}`;
  return `verify: ${payload.verdict} ${payload.fence || payload.reason} — ${moved} (job ${payload.jobId})`
    + `${payload.reason === 'hold_load' ? '; the gate run was load-attributed, re-run when the box is idle' : ''}`;
}

/**
 * `land verify`. Returns the process exit code: 0 when the verb did what it was asked (a run
 * happened, or there was provably nothing to do), 1 for a refusal that prevented the run (busy, an
 * unreadable policy, a target with no fence yet, or a run that threw).
 */
async function cmdVerify(opts, cwd, deps = {}) {
  const dir = opts.values.repo ? path.resolve(opts.values.repo) : cwd;
  const ctx = context(dir);
  let loaded;
  try {
    loaded = loadTargetLandingConfig(dir);
  } catch (error) {
    return finish(opts, payloadFor(false, 'no_config', { message: error && error.message ? error.message : String(error) }), 1);
  }
  // The bounded re-run verb. `--tip`/`--identity` select it; with NEITHER the verb keeps
  // its original meaning byte for byte (one bounded run for the current tip) — that path below is untouched.
  if (opts.values.tip !== undefined || opts.values.identity !== undefined) {
    return replayAtTip({ opts, dir, ctx, loaded, deps });
  }
  // As `land run`: only the integrator gates. A mirror refuses BEFORE it claims the
  // lease, so it can never move `refs/landing/validated/<target>` from the wrong box.
  try {
    forward.requireIntegrator(dir);
  } catch (error) {
    return finish(opts, payloadFor(false, 'not_integrator', { message: error && error.message ? error.message : String(error) }), 1);
  }
  const config = opts.values.target ? { ...loaded, target: String(opts.values.target) } : loaded;
  const target = config.target;
  // The verb exists to move the fence, and the fence is what makes a tip publishable. A
  // repository that never took merge-first has nothing to re-check, and no ref to move.
  if (!mergeFirst.fenceEnabled(config)) {
    const validated = mergeFirst.validatedTip(dir, target);
    return finish(opts, payloadFor(true, 'fence_off', { target, tip: revParseOrNull(dir, train.targetRef(target)), validated }), 0);
  }
  // The facts, and WHY they are absent — one implementation shared with the drain loop.
  const facts = mergeFirst.verifierDue(ctx, config);
  if (!facts.due) {
    const extra = { target, tip: facts.tip || null, validated: facts.validated || null };
    if (facts.reason === 'already_validated') return finish(opts, payloadFor(true, 'already_validated', extra), 0);
    if (facts.reason === 'verifier_running') return finish(opts, busyPayload(target, extra.tip, extra.validated, null), 1);
    return finish(opts, payloadFor(false, facts.reason, extra), 1);
  }
  const { due } = facts;
  // The cross-process in-flight signal — the runner lease. A live holder is working this
  // repository (possibly gating this very tip), so the verb refuses rather than racing it.
  const holder = lease.read(ctx.root);
  if (holder && !lease.isDead(holder)) {
    return finish(opts, busyPayload(target, due.tip, due.validated, holder), 1);
  }
  // A claim that loses the race is the same refusal: someone else became the runner in between.
  let record = null;
  try {
    record = lease.claim(ctx.root, { jobId: mergeFirst.verifierJobId(target, due.tip) });
  } catch (error) {
    /* REPORT: a staging failure is a refusal, never a half-claimed run — nothing was spawned */
    return finish(opts, payloadFor(false, 'claim_failed', { target, message: error && error.message ? error.message : String(error) }), 1);
  }
  if (!record) return finish(opts, busyPayload(target, due.tip, due.validated, lease.read(ctx.root)), 1);
  progress(`verify: running the landing gate once for ${target} at ${shortSha(due.tip)} (job ${mergeFirst.verifierJobId(target, due.tip)})${due.gateOverride ? ` — gate override ${due.gateOverride}` : ''}`);
  try {
    const result = await mergeFirst.verifyOnce(ctx, record.token, due, {});
    // A handed-off runner still verifying without the lease holds the verifier claim: no run started.
    if (result && result.refused) {
      return finish(opts, payloadFor(false, result.refused, { target, tip: due.tip, validated: due.validated, holder: result.holder ? { pid: result.holder.pid, tip: result.holder.tip || null } : null }), 1);
    }
    return finish(opts, runPayload(target, due, result), 0);
  } catch (error) {
    /* REPORT: the gate threw — no observation was written and the fence did not move; the run's own
       log is the evidence, and nothing is retried (one act, never a loop) */
    return finish(opts, payloadFor(false, 'run_failed', {
      target, tip: due.tip, validated: due.validated, message: error && error.message ? error.message : String(error),
    }), 1);
  } finally {
    // Our own lease, released only when it is still ours (`lease.release` re-reads the token).
    lease.release(ctx.root, record.token);
  }
}

function busyPayload(target, tip, validated, holder) {
  return payloadFor(false, 'busy', {
    target,
    tip: tip || null,
    validated: validated || null,
    holder: holder ? { pid: holder.pid, jobId: holder.jobId === undefined ? null : holder.jobId, startedAt: holder.startedAt || null } : null,
  });
}

// The ref mover the `--advance` opt-in uses is NOT re-implemented here: `merge-first.js` owns
// `advanceValidated` (the compare-and-swap on `refs/landing/validated/<target>` against the value read
// under the claim, never a blind write), and it is exposed through the `deps.advance` seam exactly as
// the hold probe injects its mover — the verb's DEFAULT is `mergeFirst.advanceValidated` itself, so there is one
// mover to keep correct, not two. A CAS the fence lost moves nothing and reports `advanced: false` —
// the next runner's tick verifies the newest tip.

/**
 * REPLAY a NAMED identity set at a NAMED tip, bounded, in this
 * process. Returns the process exit code, exactly like `cmdVerify`:
 *   0 only when EVERY named identity passed; 1 for a refusal (a malformed identity, an unresolvable tip,
 *   a foreign live claim, an unreadable budget) and 1 when any identity failed, was inconclusive, or was
 *   not reached within the budget. Without `--advance` NO ref moves; with it, a
 *   fully-green replay advances `refs/landing/validated/<target>` through the same CAS the probe uses.
 *
 * The named identities are parsed with the existing inverse `failureIdentity.parseIdentityKey` (never a
 * second parser) and validated BEFORE anything runs — a malformed key is a named refusal, never a
 * silently skipped identity. The replay itself is `verifierTipRerun.rerunIdentityAtTip`, the same
 * bounded runner the hold probe uses — never a second bounded runner.
 */
async function replayAtTip({ opts, dir, ctx, loaded, deps = {} }) {
  const target = opts.values.target ? String(opts.values.target) : loaded.target;
  const rawKeys = identityValues(opts.values.identity);
  // `--tip` names WHERE to replay and is required whenever an identity is named. A bare `--tip`
  // with nothing to replay is an operator error, not a silent no-op.
  if (!rawKeys.length) {
    return finish(opts, payloadFor(false, 'no_identity', {
      target, tip: opts.values.tip === undefined ? null : String(opts.values.tip),
      message: '--tip alone names no identity; pass at least one --identity <kind>\\0<phase>\\0<file>',
    }), 1);
  }
  if (opts.values.tip === undefined || String(opts.values.tip) === '') {
    return finish(opts, payloadFor(false, 'tip_required', {
      target, identities: rawKeys.map(displayKey),
      message: '--identity requires --tip <sha>: the replay needs a tip to run at',
    }), 1);
  }
  // Refuse a malformed / unknown-kind key by NAME, before a single replay is spent.
  const identities = [];
  for (const key of rawKeys) {
    const identity = failureIdentity.parseIdentityKey(key);
    if (!identity) {
      return finish(opts, payloadFor(false, 'bad_identity', {
        target, identity: displayKey(key),
        message: `not a canonical identity key <kind>\\0<phase>\\0<file> with a known kind: ${displayKey(key)}`,
      }), 1);
    }
    identities.push(identity);
  }
  // The tip must resolve to a COMMIT in THIS repository: a replay at a commit that does not exist judged
  // nothing. `^{commit}` is load-bearing — `git rev-parse --verify` echoes a well-formed 40-hex string
  // that names no object, so a bare `--verify` would accept a typo and hand a phantom tip to the replay.
  const tip = revParseOrNull(dir, `${String(opts.values.tip)}^{commit}`);
  if (!tip) {
    return finish(opts, payloadFor(false, 'bad_tip', {
      target, tip: String(opts.values.tip),
      message: `--tip ${opts.values.tip} does not resolve to a commit in ${dir}`,
    }), 1);
  }
  // The ONE budget: `--timeout-ms`, default the probe's own whole-probe number. A value that is not
  // a positive finite number is refused rather than silently replaced.
  const totalMs = replayBudgetMs(opts);
  if (totalMs === null) {
    return finish(opts, payloadFor(false, 'bad_timeout', {
      target, tip, message: `--timeout-ms must be a positive number of milliseconds (got ${opts.values['timeout-ms']})`,
    }), 1);
  }
  // The cross-process in-flight signal — the verifier CLAIM, the same check `land verify` makes
  // (`merge-first.js#verifierDue` → `verifierClaim.foreignLive`). A live foreign holder may be gating
  // this very tip, so the verb refuses with `foreign_verifier` rather than racing it. No lock is added.
  const claim = deps.claim || verifierClaim;
  const foreign = claim.foreignLive(ctx.root);
  if (foreign) {
    return finish(opts, payloadFor(false, 'foreign_verifier', {
      target, tip, holder: { pid: foreign.pid, tip: foreign.tip === undefined ? null : foreign.tip },
    }), 1);
  }
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const rerun = typeof deps.rerun === 'function' ? deps.rerun : verifierTipRerun.rerunIdentityAtTip;
  const jobId = deps.jobId || `replay-${target}-${tip.slice(0, 12)}`;
  progress(`verify: replaying ${identities.length} identity(ies) at ${shortSha(tip)} (job ${jobId})`);
  const started = now();
  const results = [];
  // NOT a bounded-runner loop of our own: each identity is handed to `rerunIdentityAtTip`. Every named
  // identity is MEASURED (no early exit) — an operator asking about N identities wants all N answers.
  for (const identity of identities) {
    const key = failureIdentity.identityKey(identity);
    // An identity the whole-verb budget did not reach is `unprobed` — never passing, never
    // failing. Everything after it is unreached for the same reason.
    const elapsed = now() - started;
    if (elapsed >= totalMs) {
      results.push({ key, outcome: 'unprobed', seconds: 0 });
      continue;
    }
    // The ONE budget, threaded to the replay as what is LEFT of it: a single identity can never overrun
    // the whole-verb wall clock. A budget of `Infinity` (the probe flag set to 0) keeps the replay's own
    // default bound (`null`) rather than handing a non-finite timer downstream.
    const remaining = Number.isFinite(totalMs) ? Math.max(0, totalMs - elapsed) : null;
    let result;
    try {
      // eslint-disable-next-line no-await-in-loop -- identities share the machine and are replayed one at a time
      result = await rerun({ workdir: dir, tip, identity, root: ctx.root, jobId, signal: null, config: loaded, timeoutMs: remaining });
    } catch (error) {
      /* REPORT: a replay that threw judged nothing — that is an INCONCLUSIVE identity (exit 1), never a
         pass and never a failure */
      result = { inconclusive: `replay failed: ${error.message}`, seconds: 0 };
    }
    const outcome = result && result.inconclusive ? 'inconclusive' : (result && result.passed === false ? 'fail' : 'pass');
    results.push({ key, outcome, seconds: Number(result && result.seconds) || 0 });
  }
  const seconds = Number(((now() - started) / 1000).toFixed(3));
  const failed = results.filter((row) => row.outcome === 'fail').map((row) => row.key);
  const inconclusive = results.filter((row) => row.outcome === 'inconclusive').map((row) => row.key);
  const unprobed = results.filter((row) => row.outcome === 'unprobed').map((row) => row.key);
  // Exit 0 ONLY when every named identity passed — a fail, an inconclusive replay or an identity
  // the budget never reached is exit 1, and an `unprobed` row is never counted as either.
  const ok = results.length === identities.length && results.every((row) => row.outcome === 'pass');
  let advanced = false;
  let advancedAt = null;
  // `--advance` is the operator opt-in. WITHOUT it the verb moves NO ref; WITH it a
  // fully-green replay may advance the fence through the same CAS the probe uses — and only an integrator may,
  // exactly as `land run`/`land verify` refuse on a mirror.
  if (ok && opts.flags.has('advance')) {
    try {
      forward.requireIntegrator(dir);
    } catch (error) {
      return finish(opts, payloadFor(false, 'not_integrator', {
        target, tip, results, message: error && error.message ? error.message : String(error),
      }), 1);
    }
    const mover = typeof deps.advance === 'function' ? deps.advance : mergeFirst.advanceValidated;
    const move = mover(dir, { target, tip, validated: mergeFirst.validatedTip(dir, target) });
    advanced = Boolean(move && move.advanced);
    advancedAt = move ? (move.advancedAt === undefined ? null : move.advancedAt) : null;
  }
  return finish(opts, payloadFor(ok, ok ? 'replay_passed' : 'replay_failed', {
    target,
    tip,
    results,
    identities: results.map((row) => row.key),
    failed,
    inconclusive,
    unprobed,
    advanced,
    advancedAt,
    seconds,
  }), ok ? 0 : 1);
}

// The run's own outcome. `reason` is the fence decision word
// (`advance`/`advance_no_new`/`advance_published_debt`/`hold`/`hold_load`) — the same vocabulary
// `fence-state.json` and `land status` use — so a caller can act on the verb's result without parsing
// prose. A cached PASS reports `advance_cached` (no gate ran).
function runPayload(target, due, result) {
  const fence = result.fence || (result.cached ? 'advance_cached' : 'advance');
  return payloadFor(true, fence, {
    target,
    tip: result.tip || due.tip,
    validated: due.validated,
    verdict: result.verdict || null,
    jobId: mergeFirst.verifierJobId(target, result.tip || due.tip),
    advanced: Boolean(result.advanced),
    ...(result.cached ? { cached: true } : {}),
    ...(Array.isArray(result.identities) ? { identities: result.identities } : {}),
    ...(Number.isFinite(result.seconds) ? { seconds: result.seconds } : {}),
    // The override that let an owed verifier past an in-flight gate-first train gate
    // (`fence_red` / `starved`); absent on every ordinary run, exactly as the drain loop's line is.
    ...(due.gateOverride ? { gateOverride: due.gateOverride } : {}),
  });
}

function finish(opts, payload, exitCode) {
  emitJsonOrLine(opts, payload, humanLine(payload));
  return exitCode;
}

module.exports = {
  configure,
  cmdVerify,
  humanLine,
  busyPayload,
  runPayload,
  // The bounded re-run verb's own seams, exported so the acceptance suite can drive them
  // directly (the pure list/budget helpers, and the replay itself behind its injected deps).
  replayAtTip,
  identityValues,
  replayBudgetMs,
  displayKey,
};
