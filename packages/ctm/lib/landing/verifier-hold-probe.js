'use strict';
// The HOLD PROBE.
//
// The damage this closes: the validated fence (`refs/landing/validated/<target>`) is stuck because every
// 2-3 h FULL verify starts on a tip that still carries the identities the LAST hold was raised on. The
// fence state already names them (`holdReason` plus `holdIdentities`, `test\u0000\u0000<path>`), and the
// next run re-gates the whole tree to re-learn the same rows.
//
// So BEFORE a full gate starts on candidate tip T, the probe replays the fence's own hold identities —
// ALONE, on T, lints first — and skips the full gate when any of them still fails. The information is
// already in the fence file; the probe spends seconds to answer a question the gate answers in hours.
//
// PROOF MOVES THE FENCE. A probe that measured EVERY held identity GREEN at T — and whose T is inside the
// commit-count freshness window — ADVANCES `refs/landing/validated/<target>` to T, with no full gate
// (`mayAdvance`, below). This is the inversion the probe's first version left behind: a `clear` probe used
// to fall through to the full gate while a `still_red` probe was the only outcome that skipped it. The one
// moment the system holds proof that everything is green is now the moment it stops spending. It is a
// different-revision re-proof (T′ may carry the fix or a new break), and it is still NOT a second verdict
// and still never cancels a run in flight (this module has no signal and no abort).
//
// EVERY identity in the probe set is replayed: the probe does NOT stop at the first failure — a hold whose
// size depends on test order is not a measurement. The verdict is `still_red` when any identity still
// fails, `clear` when the whole set was MEASURED — non-empty, every identity a `pass` — and `inconclusive`
// otherwise: identities the whole-probe budget never reached, a replay that judged nothing, and a probe set
// with nothing replayable in it. Both non-`clear` verdicts are conservative — neither advances the fence —
// and an identity the budget did not reach is reported `unprobed` and is NEVER called passing or failing.
// The hold re-stated on `still_red` is exactly the MEASURED failing set: `probe.failing`, never the
// pre-loop `probe.keys`.
//
// `LAND_VERIFIER_HOLD_PROBE=0` restores today's behaviour byte for byte (the probe is never consulted).
// `LAND_VERIFIER_PROBE_TIMEOUT_S` (default 900) bounds ONE identity's replay; `LAND_VERIFY_PROBE_TOTAL_S`
// (default 1800) bounds the WHOLE probe. All are read per call, like every sibling `LAND_*` switch.
//
// A PROBE IS NOT A VERDICT, and may not stand in for one for ever. A still-red probe can otherwise hold
// the fence for hours: several probes return `hold_probe` at different tips, each stamping `probeAt` so
// the next run (a NEWER tip) probes again — and the aliveness of the red is the one thing nobody ever
// decides. So `probeApplies` gains an escalation rule: a still-red probe older than
// `LAND_PROBE_ESCALATE_MS` (default 900 000 = 15 min) escalates to the full gate at the CURRENT tip. The
// `probeAt === due.tip` guard — at the tip a probe already measured, the gate runs — is kept and
// documented rather than reinvented; it is what incidentally ends such an outage.
//
// The probe also applies to an `unclassified_fail` hold — the reason a run holds when an uncovered phase
// (`privacy`, `derived-fresh`, `oss-isolation-lint`) made `fenceHoldReason` say "nothing proved this".
// There the probe SET is `holdNewIdentities` (the introduced subset triage DID prove new against V) and
// never `holdIdentities` (which carries the uncovered phase and may be base-red); a null/empty set is
// nothing to measure, so it is `inconclusive` and the full gate runs exactly as it would have.
// `LAND_VERIFIER_PROBE_UNCLASSIFIED=0` drops back to `new_failure` only.
//
// The probe SET stays narrow, but the REFERENCE SET a `clear` must have MEASURED is the whole hold for
// every reason (`failedVerdictIdentities`). Reading the narrow `holdNewIdentities` as proof enough that
// the rest of `holdIdentities` was base-red at V is unsound: nothing ever proved that, and an assumption
// that advanced V past two unmeasured `phase` identities whose red was then no longer run at all is the
// failure this guards against — see `failedVerdictIdentities` for the rule. A `phase` identity is far
// from unmeasurable, though: it is redundant with the same-phase rows the run already named, so it counts
// as measured when the reference set carries a GREEN same-phase identity (`phaseCoveredByReference`) — the
// common one-flaky-test hold still clears, and only a phase with no same-phase row at all keeps the hold.
//
// A PASS REQUIRES THE CASE TO HAVE BEEN EXECUTED — a replay that SKIPPED (or excused) the identity is
// never green. If a run failed on two files and an auto-quarantine commit then landed their cases in
// `tests/quarantine.json`, a HOLD PROBE replaying both files would see the project runner SKIP the
// quarantined cases (development mode accepts a quarantined failure, exit 0), read the skip as `pass`,
// return `clear`, and ADVANCE the validated fence (`reason: probe_green`) — with no fix existing. `pass`
// therefore needs POSITIVE evidence — `result.passed === true` — while `passed` absent/null, an
// `inconclusive` replay, or a `skipped` one all read `inconclusive`, which never advances.
//
// That case was first closed by replaying with release mode ON (`bypassQuarantine`), so a quarantined case
// became a FAIL. The cost showed: a case JUST quarantined by a fix request made release mode fail it
// again, the probe read a fresh red, and the run held (FAIL) within a minute — without ever running the
// full gate. The probe replaces that: a replay is DIAGNOSTIC and ALWAYS runs the launchers in development mode
// (`rerunOnBase` forces both release vars to `0`), and a file whose receipt is QUARANTINED is its own
// outcome `quarantined` — executed-and-excused, never a pass and never a red — which `probeOutcome` maps
// to the `quarantined` row that makes the verdict `inconclusive` and lets the full gate decide.
//
// A `still_red` probe is NEVER the verdict. It settles the red early (fix request + quarantine, so fixes
// start in parallel) and names the failing identities on stderr, then returns `null` so the caller runs
// the FULL gate — whose ONE verdict reports every failure. The probe writes no FAIL observation and no
// verify metric row, so it can never be counted as a verifier FAIL (`stats.js#verifyFrom` counts every
// `event:'verify'` row).

const verifierTipRerun = require('./verifier-tip-rerun');
const failureIdentity = require('./failure-identity');
const { boolFlag, intFlag } = require('../env-flags');
// The commit-count freshness window is read from the repo (`git rev-list --count`), the ONE
// git primitive this module needs. `git.js` is the leaf of `lib/landing/` (no local requires), so this
// adds no cycle.
const { git } = require('./git');
// Both require nothing from merge-first (fence-status.js:11 says so for itself), so no dependency cycle.
const fenceStatus = require('./fence-status');
// The fence's observation WRITER, which reads the live ref immediately before writing. It requires no
// landing module that requires this one, so the edge is one-way.
const { observeFence } = require('./fence-advance');
const queue = require('./queue');
const portCensus = require('./port-census');

// On in source, off only when the operator says so — read per call, never at load, so a long-lived
// runner and a test each see the environment their process was started with.
function holdProbeEnabled() {
  return boolFlag('LAND_VERIFIER_HOLD_PROBE', true);
}

// The per-identity bound for ONE probe replay, in ms. Default 900 s — the same order as a single
// gate phase, and deliberately shorter than a full gate so a hung probe cannot hold the runner past it.
function probeTimeoutMs() {
  const seconds = Number(process.env.LAND_VERIFIER_PROBE_TIMEOUT_S || 900);
  return (Number.isFinite(seconds) && seconds > 0 ? seconds : 900) * 1000;
}

// The WHOLE-probe wall-clock budget, in ms. Default 1800 s, read through the registered flag
// (`lib/env-flags.js` — the one module allowed to read a `LAND_*`/`CTM_*` flag name). A non-positive
// value — `'0'`, the falsy token — disables the CAP only, never the probe: the identity replay
// still runs, it is just no longer bounded by anything but the per-identity bound above. When the budget
// IS exhausted, the identities it did not reach are reported `unprobed` and are never called passing or
// failing. Read per call, like every sibling `LAND_*` switch.
function probeTotalMs() {
  const seconds = intFlag('LAND_VERIFY_PROBE_TOTAL_S', 1800);
  return seconds > 0 ? seconds * 1000 : Infinity;
}

// An UNCLASSIFIED hold — `[test-gate] failing: phase=<name>` naming a phase
// nothing in the run covers, so `fenceHoldReason` answers `unclassified_fail` — is probed too, but on a
// NARROWER set: only the identities triage proved NOT base-red at V (`holdNewIdentities`), never the
// uncovered phase and never an identity that may already be red at V. The safety argument is the same
// one the rule states: an identity proven new against V that still fails ALONE on T' makes the full gate on
// T' hold as well, and the tip rerun would replay the very run the probe just failed. `probeApplies`
// accepts that reason only behind this switch; `LAND_VERIFIER_PROBE_UNCLASSIFIED=0` restores the
// `new_failure`-only behaviour byte for byte.
function holdProbeUnclassifiedEnabled() {
  return boolFlag('LAND_VERIFIER_PROBE_UNCLASSIFIED', true);
}

// How long a `still_red`
// probe may stand in for a verdict before the run escalates to a FULL gate at the current tip. Default
// 900 000 ms = 15 min — a few probe cycles at the usual cadence and
// well under the 60-min green target, so the cheap measurement is not thrown away and a red can never be
// measured ONLY by probes indefinitely. Read per call through the registered accessor (`lib/env-flags.js`
// — the one module allowed to read a `LAND_*` flag name), ON in source.
function probeEscalationMs() {
  return intFlag('LAND_PROBE_ESCALATE_MS', 900000);
}

// How long ago the LAST observation was written — the probe's own age. `holdAt` is the ms stamp
// `fence-status.js#noteFenceObservation` writes on EVERY non-advance observation, and the still-red arm
// below is what writes `probeAt`; so a state carrying `probeAt` is a state whose last observation WAS a
// still-red probe. A number (the writer's form) and an ISO string (hand-written state, an older writer)
// both read; anything else is NaN — "no measurement of age", never a fabricated zero.
function observationAgeMs(state, nowMs) {
  const raw = state && state.holdAt;
  const at = typeof raw === 'string' ? Date.parse(raw) : Number(raw);
  return Number.isFinite(at) ? nowMs - at : NaN;
}

// Is the LAST still-red probe old enough that the run must stop measuring cheaply and
// produce a real verdict? True only when the last observation was a probe (`probeAt`) AND its age is
// KNOWN and at or past the bound. An unknown age does NOT escalate: absence of a clock reading is not
// evidence of age, and the alternative would make every older state file un-probeable (the
// optimisation would be gone in exactly the repositories that most need it).
function probeEscalated(state, nowMs) {
  if (!state || !state.probeAt) return false;
  const ageMs = observationAgeMs(state, nowMs);
  return Number.isFinite(ageMs) && ageMs >= probeEscalationMs();
}

// The probe runs iff the switch is on, the fence is holding for a NEW failure (or,
// under the switch, an UNCLASSIFIED one), it is the SAME fence the run is about to certify, the
// candidate tip is not the tip a PREVIOUS probe ran at, and that previous probe is not itself overdue.
// PURE apart from the two per-call flag reads: no repository read here (the caller holds the state it
// already read), and the clock is the caller's (`now`), never an implicit `Date.now()` inside a decision.
//
// The `probeAt` guard keys on the tip the LAST probe ran at (the writer sets it) — NEVER on
// `state.tip`. Keying on `state.tip` was unsatisfiable: a probe re-states the hold with `tip: due.tip`, so
// the run right after it could never probe the same held set twice, and a probe whose result was NOT
// consumed (an `inconclusive` probe advances nothing and falls through to the gate) was suppressed
// instead of retried. `probeAt` is written by the still-red arm AND by nothing else, so a run at a tip no
// probe has measured yet replays the hold; a run at a tip a probe already measured does not.
//
// That guard IS the rule — AT THE CURRENT TIP a prior probe never stands in for the
// gate. A probe already ran at this exact tip, measured nothing new, and returned a hold; another replay
// over the same bytes cannot answer a different question, so the full gate runs. Making this intentional
// is what incidentally ended an outage in which a run gated only because a probe had stamped `probeAt`. A
// probe at a STALE tip — `probeAt !== due.tip`, i.e. main moved since — still short-circuits:
// that is the redundancy the probe exists to remove.
//
// A still-red probe at a stale tip escalates once it is older than
// `LAND_PROBE_ESCALATE_MS`, so a red can be measured cheaply but never ONLY cheaply. Both arms return
// `false` for the same reason and with the same consequence — `holdBeforeGate` returns `null` and the
// caller runs the full gate at the current tip.
//
// @param {{state?: object|null, due?: object|null, now?: number|Function|null}} [o] `now` is the clock
//        the probe bound is measured against (a number or a function); absent ⇒ `Date.now`.
function probeApplies({ state = null, due = null, now = null } = {}) {
  if (!holdProbeEnabled()) return false;
  if (!state || !due) return false;
  const candidate = state.holdReason === 'new_failure'
    || (state.holdReason === 'unclassified_fail' && holdProbeUnclassifiedEnabled());
  if (!candidate) return false;
  if (state.validated !== due.validated) return false;
  if (!due.tip) return false;
  if (state.probeAt === due.tip) return false; // This tip was already measured — the gate runs
  if (probeEscalated(state, probeClockMs(now))) return false; // The last probe is overdue — escalate
  return true;
}

// The probe bound's clock: a number (a frozen clock), a function (the probe's own `deps.now` seam), or
// `Date.now`. Kept local so `probeApplies` stays free of a raw `Date.now()` the caller cannot pin.
function probeClockMs(now) {
  if (typeof now === 'function') {
    const value = Number(now());
    return Number.isFinite(value) ? value : Date.now();
  }
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  return Date.now();
}

// The kill switch. On in source, off only when the operator says so — read per call,
// never at load, exactly like every sibling `LAND_*` switch. `LAND_PROBE_ADVANCE=0` restores today's
// behaviour byte for byte: a cleared probe falls through to the full gate and moves no ref.
function advanceEnabled() {
  return boolFlag('LAND_PROBE_ADVANCE', true);
}

// The FRESHNESS WINDOW, in COMMITS. Chromium CQ's own 1300 — a wall-clock
// TTL would silently drop a hold that was simply never re-run (a "wrong for us" note). Read per
// call through the registered accessor (`lib/env-flags.js` — the one module allowed to read a `LAND_*`
// flag name). A non-finite/absent value reads as the default.
function reuseCommits() {
  return intFlag('LAND_FENCE_REUSE_COMMITS', 1300);
}

// How far the repo moved between the tip the hold was raised on and the tip the probe ran
// at — `git rev-list --count <from>..<to>`, the commits `to` carries that `from` does not. A count that
// cannot be formed (an absent tip, a git that refused) is `Infinity`, so `mayAdvance` treats it as "too
// far to trust" and never advances on it. Never throws: the probe is evidence, and a missing count is
// simply no evidence.
function commitsBetween(workdir, fromTip, toTip) {
  if (!workdir || !fromTip || !toTip) return Infinity;
  try {
    const count = Number(git(workdir, ['rev-list', '--count', `${fromTip}..${toTip}`]).trim());
    return Number.isFinite(count) ? count : Infinity;
  } catch (error) {
    /* REPORT: no count is no evidence — `Infinity` is "too stale", never "zero commits moved" */
    return Infinity;
  }
}

/**
 * MAY THIS PROBE ADVANCE THE FENCE? PURE: no repository
 * read (the caller passes `commitsBetween`) and no clock; only the two per-call flag reads. True iff
 *   * the probe kill switch is on (`LAND_PROBE_ADVANCE`, default true);
 *   * `probe.verdict === 'clear'` — EVERY held identity was measured GREEN. An `inconclusive` probe MUST
 *     NOT advance: an identity the whole-probe budget never reached is not evidence, and neither is
 *     a `still_red` one;
 *   * the probe actually ran at a tip (`probe.tip` truthy — a probe with no tip proved nothing);
 *   * `commitsBetween <= reuseCommits()` — the commit-count freshness window. Expressed in
 *     COMMITS, not minutes (a calendar TTL would drop a hold that was never re-run).
 *
 * @param {{probe: object, state: object, commitsBetween: number}} o  `state` is accepted for call-site
 *        symmetry (the fence record and the window travel together); the decision reads only `probe` and
 *        the caller-computed `commitsBetween`.
 * @returns {boolean}
 */
function mayAdvance({ probe = null, commitsBetween: distance = null } = {}) {
  if (!advanceEnabled()) return false;
  if (!probe || probe.verdict !== 'clear') return false;
  if (!probe.tip) return false;
  return Number.isFinite(distance) && distance <= reuseCommits();
}

// The probe SET: the fence's own keys parsed back with `parseIdentityKey` and kept only where
// `rerunnable()` says the identity can be replayed alone. Two shapes are dropped: a `phase` identity
// (it names no command and no directory), and a `test` identity whose phase ran
// the file through a harness this module cannot reproduce (`verifier-tip-rerun.js#foreignHarnessPhase`:
// `export-layout`, the render phases). An identity that cannot be FAITHFULLY replayed must never block
// a run, and must never clear one either: dropping it leaves the probe set empty, so the verdict is
// `inconclusive` and the full gate decides. Lints come BEFORE tests: a red lint is the cheaper
// and more common hold, so it is replayed first. Order within a kind is the fence's own order (stable
// sort).
//
// The KEYS read are `holdNewIdentities` for an `unclassified_fail` hold and `holdIdentities`
// otherwise — never `holdIdentities` for an unclassified hold, whose list also carries the uncovered
// phase (an identity that may be base-red). A null/empty `holdNewIdentities` is an EMPTY probe set: a
// measurement nobody made is never a hold, and it is never an ADVANCE either, so
// the full gate decides.
//
// This is the probe SET only — what gets REPLAYED. What a `clear` must have MEASURED is
// a separate, WIDER question (`failedVerdictIdentities`): the whole hold, for every reason. Reading the
// narrow set here is a cost decision; reading it as the reference set is what can hide a red.
function probeIdentities(state) {
  const unclassified = Boolean(state) && state.holdReason === 'unclassified_fail';
  const source = unclassified ? state.holdNewIdentities : (state && state.holdIdentities);
  const keys = Array.isArray(source) ? source : [];
  const parsed = [];
  for (const key of keys) {
    const identity = failureIdentity.parseIdentityKey(key);
    if (identity && verifierTipRerun.rerunnable(identity)) parsed.push(identity);
  }
  const rank = (identity) => (identity.kind === 'lint' ? 0 : 1);
  return parsed
    .map((identity, index) => ({ identity, index }))
    .sort((a, b) => rank(a.identity) - rank(b.identity) || a.index - b.index)
    .map((entry) => entry.identity);
}

// ── what a `clear` verdict must have MEASURED ────────────────────────────────────────────────────
//
// A probe may never clear a red it did not run. The verdict the probe replaces NAMED ITS OWN identities
// — `state.identities`, the list `fenceDecision`/`fenceHoldReason` read — and that list can carry a
// `test` row, a `phase` row and a `lint` row:
//
//   test   <phase>   <path>
//   phase  <phase>   <phase>
//   lint   <phase>   <path>
//
// while `holdIdentities` — the ONE list `probeIdentities` reads — may carry only the first, spelled
// WITHOUT a phase (`test\0\u0000<path>`). That spelling is not an accident: `merge-first.js#newIdentities`
// mints every test identity with `phase: ''` (it re-derives the files from the base rerun, which knows no
// gate phase), and the `phase` and `lint` rows are minted by `failure-attribution.js#attributePhaseIdentities`
// into the RUN's own identity list, which `newIdentities` never sees. So a probe can replay one file green,
// the verdict be `clear`, `mayAdvance` return true and the fence ADVANCE past a red nothing in the probe had
// measured — an oss-isolation lint `--check --ratchet` still exits 1 at the tip the fence certified.
//
// So `clear` also requires that EVERY identity of the FAILED VERDICT was either replayed GREEN by
// this probe or is a `phase` identity COVERED by a replayed-green identity of the SAME phase. Anything
// else — an identity the fence held that the probe set never contained, one `rerunnable()` refuses, one
// the whole-probe budget never reached, one whose replay judged nothing — is reported in the result's
// `unreplayable` list and makes the verdict `inconclusive`, never `clear`: the full gate decides.
//
// Probing an `unclassified_fail` hold on the NARROWER set `holdNewIdentities` (the subset triage PROVED
// new against V) and using that narrow list ALONE as the reference is unsound, on the theory that
// `holdIdentities` minus `holdNewIdentities` are the identities base-red at V.
//
// That theory has a counter-example: a fence state can carry
//
//   holdIdentities    test   ctm-changed        <path>
//                     phase  ctm-changed        ctm-changed
//                     phase  ctm-render-edited  ctm-render-edited
//   holdNewIdentities test   (no phase)        <path>
//
// A probe that replays the one introduced TEST green, takes the narrow list as its reference, and finds
// nothing unmeasured calls the verdict `clear` and ADVANCES `refs/landing/validated/main` (`reason:
// probe_green`). Neither `phase\0ctm-changed` nor `phase\0ctm-render-edited` was ever measured — triage
// left BOTH unclassified — and the render phase runs only the specs edited in `V..tip`, so it cannot be
// base-red at V at all. Moving V past the commit that edited that render spec means later verifies stop
// running the spec entirely: the red is HIDDEN, not proven green.
//
// The rule: the reference set is the WHOLE hold — `identities`, `holdIdentities` and `holdNewIdentities`
// unioned — for EVERY hold reason. An identity of that reference is accounted for
// only when it was (a) replayed GREEN by this probe (or is a `phase` identity covered by a green identity
// naming the same phase), or (b) proven base-red at V by triage — an EXPLICIT, recorded proof, never the
// mere ABSENCE of the identity from `holdNewIdentities`. This module records no such proof today (the
// writer, `merge-first.js#newIdentities` / `fence-status.js#noteFenceObservation`, is outside this change),
// so (b) is empty today. An identity of the reference is therefore accounted for only by a replayed-green
// row (or, for a `phase`, by a green same-phase row of the reference — `phaseCoveredByReference`); every
// other identity, in particular one triage left unclassified, lands in `unreplayable` and makes the verdict
// `inconclusive`: the full gate decides. Pure.
function failedVerdictIdentities(state) {
  if (!state || typeof state !== 'object') return [];
  // `holdUnmeasured` — the phases the RUN ITSELF reported INCONCLUSIVE — joins the
  // reference set for the same reason `holdIdentities` did: a probe that replayed only the run's failing
  // tests must not advance `validated` while a phase of that run was never measured. Such an identity is a
  // `phase` (it names no command), so it is never `unreplayable` on its own account but — with no
  // same-phase GREEN identity in the reference (`phaseCoveredByReference`) — it lands there and the verdict
  // is `inconclusive`. An empty/absent list (every state written before this field existed) reads as none.
  const lists = [state.identities, state.holdIdentities, state.holdNewIdentities, state.holdUnmeasured];
  const parsed = [];
  const seen = new Set();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const key of list) {
      const identity = failureIdentity.parseIdentityKey(key);
      if (!identity) continue;
      const canonical = failureIdentity.identityKey(identity);
      if (seen.has(canonical)) continue;
      seen.add(canonical);
      parsed.push(identity);
    }
  }
  return parsed;
}

// Was ONE identity of the failed verdict MEASURED by this probe, and how? `measured` is the probe set
// zipped with its own result rows (`{identity, outcome}`), so this walks the probe's real evidence —
// never the pre-loop keys. Three rules, and each one is a deliberate reading of
//   * a `phase` identity is covered by a replayed-GREEN identity naming the SAME phase (it names no
//     command and no directory, so it can never be replayed itself — the redundancy rule);
//   * a `test`/`lint` identity is matched to a probed identity of the SAME `kind` and `key`. Its
//     `phase` is deliberately NOT compared: the two lists spell the same file differently by
//     construction (see above), and a phase-insensitive match is what keeps a REAL hold clearing at all;
//   * a `test` identity this module cannot faithfully replay (`rerunnable()` refuses a foreign harness
//     phase) is NEVER matched, whatever was replayed: a native replay of a file an
//     exported tree or a Playwright phase ran is a different measurement, not a re-proof of this one.
// `null` = not measured at all (dropped, refused, unprobed, or an inconclusive replay). Pure.
function measuredOutcome(identity, measured) {
  if (!identity) return null;
  if (identity.kind === 'phase') {
    const phase = String(identity.phase || '');
    return measured.some((row) => row.outcome === 'pass' && String(row.identity.phase || '') === phase) ? 'pass' : null;
  }
  if (!verifierTipRerun.rerunnable(identity)) return null;
  const row = measured.find((entry) => entry.identity.kind === identity.kind && entry.identity.key === identity.key);
  return row ? row.outcome : null;
}

// A `phase` identity is ALSO accounted for when the REFERENCE SET — the whole
// hold, `failedVerdictIdentities` — holds a non-`phase` identity of the SAME phase whose `measuredOutcome`
// is `pass`. That is the COMMON `unclassified_fail` hold: `holdIdentities` = [test\0ctm-changed\0F,
// phase\0ctm-changed\0ctm-changed] with `holdNewIdentities` = [test\0\0F]. The probe replays the UNPHASED
// row green, `measuredOutcome` accounts for the PHASED test by `kind`+`key`, and this makes the `phase`
// line redundant too — the same reading `fence-decision.js#hasUncoveredPhase` takes of a
// `[test-gate] failing: phase=<name>` line. A `phase` with NO non-`phase` identity in the reference set
// (such as `phase\0ctm-render-edited`) is NOT covered and stays `unreplayable`. A same-phase
// identity that measured `fail` needs no arm here: any `fail` already wins the verdict as `still_red`.
// Pure.
function phaseCoveredByReference(phaseIdentity, reference, measured) {
  const phase = String(phaseIdentity.phase || '');
  if (!phase) return false;
  return reference.some((candidate) => candidate !== phaseIdentity && candidate.kind !== 'phase'
    && String(candidate.phase || '') === phase && measuredOutcome(candidate, measured) === 'pass');
}

// The canonical, de-duplicated union of key lists, in list order —
// `probe.failing` first, then `probe.unreplayable`. Both are already canonical (`identityKey`), but a
// caller-injected probe (`deps.holdProbe`) need not be, so each entry is re-canonicalized through the
// same parse/emit pair, and a key that does not parse is kept as-is rather than dropped: this builds
// the fence's record of what the FAIL named, and silently losing an entry is the very loss this guards
// against.
function unionIdentityKeys(lists) {
  const out = [];
  const seen = new Set();
  for (const list of lists) {
    for (const entry of (Array.isArray(list) ? list : [])) {
      const identity = failureIdentity.parseIdentityKey(entry);
      const key = identity ? failureIdentity.identityKey(identity) : entry;
      if (typeof key !== 'string' || !key || seen.has(key)) continue;
      seen.add(key);
      out.push(key);
    }
  }
  return out;
}

// What ONE replay result means. `pass` needs POSITIVE evidence — the
// replay must say `passed === true`. A result that judged nothing (`inconclusive`), one whose cases the
// launcher SKIPPED or excused (`skipped`), and one that carries no `passed` field at all
// (`undefined`/`null` — no positive evidence) are ALL `inconclusive`, never `pass`; `passed === false`
// is the one measured red. A QUARANTINED replay (`result.quarantined`,
// from `verifier-tip-rerun.js#rerunIdentityAtTip`) is checked FIRST and is its own `quarantined` row —
// neither a pass nor a fail. PURE.
function probeOutcome(result) {
  if (!result) return 'inconclusive';
  if (result.quarantined) return 'quarantined';
  if (result.inconclusive || result.skipped) return 'inconclusive';
  if (result.passed === true) return 'pass';
  if (result.passed === false) return 'fail';
  return 'inconclusive';
}

// Why a result was `inconclusive` (or `quarantined`) — the replay's own words when it has any
// (`inconclusive`, `skipped`, `quarantined`), else a fixed phrase. Never read by a decision; it is the
// log line a human reads. PURE.
function probeReason(result) {
  if (result && result.quarantined) return `${result.file || result.key} is quarantined at the tip — the full gate decides`;
  if (result && typeof result.inconclusive === 'string' && result.inconclusive) return result.inconclusive;
  if (result && result.skipped) return 'the identity was skipped or quarantined on the tip — never a pass';
  return 'the replay reached no verdict';
}

/**
 * Replay EVERY identity of the fence's hold set, alone, on `due.tip`. There is no
 * early exit: the whole set is measured, so the re-stated hold's size is reality and not test order. The
 * whole-probe budget (`LAND_VERIFY_PROBE_TOTAL_S`) is checked BEFORE each replay; identities it did not
 * reach are `unprobed` — never passing and never failing. An `inconclusive` replay judged nothing, so it
 * is neither, and the loop carries on.
 *
 * @param {object} o
 * @param {object} o.ctx   the runner context (`ctx.root`, `ctx.cwd`)
 * @param {object} o.due   `verifierNeeded`'s due facts (`tip`, `target`, `validated`, `config`)
 * @param {object} o.state the fence-state record (`readFenceState`, already read by the caller)
 * @param {object} [o.deps] test seams: `rerun` (default `verifier-tip-rerun#rerunIdentityAtTip`),
 *                          `jobId` (the worktree/log id the replay runs under), `signal`, `now`
 *                          (the clock the whole-probe budget is read against; default `Date.now`)
 * @returns {Promise<{verdict: 'still_red'|'clear'|'inconclusive', seconds: number,
 *                    results: Array<{key: string, outcome: 'pass'|'fail'|'inconclusive'|'unprobed', seconds: number}>,
 *                    failing: string[], unprobed: string[], unreplayable: string[], keys: string[],
 *                    tip: string, timeoutMs: number}>}
 *   `keys` is the PROBE SET (every replayable hold identity, canonical key form); `failing` is the subset
 *   that was still red — the MEASURED hold — and `unprobed` the subset the budget never
 *   reached. `verdict` is `still_red` iff `failing.length > 0`; else `clear` iff the probe set was
 *   NON-EMPTY, produced a `pass` row for every identity (it *measured* them all green) AND
 *   `unreplayable` is empty; else `inconclusive` — including a probe set with nothing replayable in it,
 *   one whose replay judged nothing, and one that measured its own set green while the FAILED
 *   VERDICT the probe replaces named identities it never ran. `unreplayable` is that last set: the
 *   canonical keys of the failed verdict's identities this probe did not measure green (dropped, refused,
 *   unprobed, or inconclusive), which is what the log prints when a `clear` is refused. `tip` is the tip
 *   the probe ran at.
 */
async function probeHold({ ctx, due, state, deps = {} } = {}) {
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const started = now();
  const rerun = typeof deps.rerun === 'function' ? deps.rerun : verifierTipRerun.rerunIdentityAtTip;
  const identities = probeIdentities(state);
  const keys = identities.map(failureIdentity.identityKey);
  // A distinct id from the run's own (`verify-<target>-<tip12>`): the replay's worktree and log are
  // `<jobId>-probe`, so a probe that CLEARS cannot leave bytes in the log the following gate reads.
  const jobId = deps.jobId || `probe-${due.target}-${String(due.tip).slice(0, 12)}`;
  const timeoutMs = probeTimeoutMs();
  const totalMs = probeTotalMs();
  const results = [];
  const failing = [];
  const unprobed = [];
  // The probe set zipped with its OWN evidence: `measuredOutcome` walks this, never the
  // pre-loop keys, so an identity counts as measured only if a replay actually produced a row for it.
  const measured = [];
  for (const identity of identities) {
    const key = failureIdentity.identityKey(identity);
    // Check the WHOLE-probe budget before spending on the next identity. An identity the budget did
    // not reach is `unprobed` — the one spelling that is neither a pass nor a failure.
    if (now() - started >= totalMs) {
      unprobed.push(key);
      results.push({ key, outcome: 'unprobed', seconds: 0 });
      measured.push({ identity, outcome: 'unprobed' });
      continue;
    }
    let result;
    try {
      // eslint-disable-next-line no-await-in-loop -- identities share the machine and are replayed one at a time
      result = await rerun({
        workdir: ctx.cwd, tip: due.tip, identity, root: ctx.root, jobId, signal: deps.signal, config: due.config, timeoutMs,
      });
    } catch (error) {
      /* REPORT: a replay that threw judged nothing — that is an INCONCLUSIVE identity, never a hold
         so the loop carries on and the full gate decides */
      result = { inconclusive: `hold probe failed: ${error.message}`, seconds: 0 };
    }
    // A `pass` needs POSITIVE evidence: see `probeOutcome`/`probeReason`. `passed`
    // absent/`null` (no positive evidence), an `inconclusive` replay, and a `skipped` one are all
    // `inconclusive`, never `pass`; `passed === false` is the one measured red; and a QUARANTINED replay
    // is its own `quarantined` row.
    const outcome = probeOutcome(result);
    const reason = outcome === 'inconclusive' ? probeReason(result) : null;
    results.push({ key, outcome, seconds: Number(result && result.seconds) || 0, ...(reason ? { reason } : {}) });
    measured.push({ identity, outcome });
    // NO break: every identity in the probe set is measured, so the hold is reality, not test order.
    // Only a MEASURED red is `failing`; a `quarantined` row is neither a pass nor a fail (it makes
    // `measuredGreen` false below, so the verdict is `inconclusive` and the full gate decides).
    if (outcome === 'fail') failing.push(key);
  }
  const seconds = Number(((now() - started) / 1000).toFixed(3));
  // `clear` means the probe MEASURED every held identity green — nothing failing, nothing
  // the budget left unprobed, nothing whose replay judged nothing (an `inconclusive` replay: "the tip
  // rerun was stopped", "…did not run on the tip"), and a NON-EMPTY held set. Anything less is
  // `inconclusive`, and an `inconclusive` probe never advances ("an inconclusive probe is
  // conservative: it neither advances nor narrows" — the anti-goal "do not let a probe clear an identity
  // it did not actually run"). This is what keeps a hold with nothing replayable (`unclassified_fail`,
  // the fallback shape) falling through to the full gate instead of advancing on a probe that measured
  // nothing: `clear` requires a MEASUREMENT, not the absence of one.
  const measuredGreen = results.length > 0 && results.every((row) => row.outcome === 'pass');
  // `clear` was "the probe SET was non-empty and all green" — a statement about the probe set
  // only. It never asked whether the probe set COVERED the verdict it replaces, and it can fail to:
  // `holdIdentities` can have lost the run's `phase`/`lint` rows, so one green file clears a
  // fence onto a tip where `oss-isolation-lint` still exits 1. So the reference set is the FAILED
  // VERDICT's own identities (`failedVerdictIdentities`) and every one of them must have been MEASURED —
  // green, or (for a `phase`) covered by a green identity naming the same phase. Anything less is
  // `unreplayable`, named in the result, and the verdict is `inconclusive`: the full gate decides.
  //
  // `failedVerdictIdentities` is the WHOLE hold for EVERY reason — triage does not
  // narrow it to `holdNewIdentities` for an `unclassified_fail` hold, because the identities it dropped
  // were never proven base-red at V (see the function). The probe SET is still the narrower list, so an
  // identity replayed green is still measured; a `phase` identity is accounted for by a GREEN
  // same-phase identity of the reference set (`phaseCoveredByReference`) and everything else
  // unreplayed is `unreplayable`, so an unmeasured red makes the verdict `inconclusive` and no fence moves.
  const reference = failedVerdictIdentities(state);
  const unreplayable = reference.filter((identity) => {
    const outcome = measuredOutcome(identity, measured);
    if (outcome === 'pass' || outcome === 'fail') return false;
    // A `phase` names no command, so it can never be replayed itself: it is measured THROUGH the reference
    // set's own same-phase rows (`phaseCoveredByReference`), never by assuming the phase is base-red.
    if (identity.kind === 'phase') return !phaseCoveredByReference(identity, reference, measured);
    return true;
  }).map(failureIdentity.identityKey);
  const verdict = failing.length ? 'still_red' : (measuredGreen && unreplayable.length === 0 ? 'clear' : 'inconclusive');
  // The log says WHY a `clear` was refused — the same stderr channel `portPreflight` uses for a
  // measurement the box made impossible. Data-only for the DECISION (the verdict below never reads the
  // write); a probe that advances writes nothing here.
  if (verdict === 'inconclusive' && unreplayable.length > 0) {
    process.stderr.write(`[verifier] probe inconclusive: ${unreplayable.length} identit${unreplayable.length === 1 ? 'y was' : 'ies were'} of the failed verdict not measured green — ${unreplayable.join(', ')}\n`);
  }
  return { verdict, seconds, results, failing, unprobed, unreplayable, keys, tip: due.tip, timeoutMs };
}

/**
 * THE ENVIRONMENT PREFLIGHT, the other half of this file's one
 * call: it runs BEFORE the gate, on EVERY verify (the hold replay only applies to some runs, the
 * census is about the BOX and is measured every time).
 *
 * One census, one `port_census` metrics row, and — when the box is out of ephemeral ports — the
 * run-level flag the identity parser reads (`failure-identity.js#identitiesFromLog({ portStarved })` →
 * every red is `loadAttributed` → `fenceDecision` answers `hold_load`, never a code red).
 *
 * It can NEVER fail a run by itself: a probe that throws, an unreadable /proc and an unwritable
 * metrics dir all degrade to "census unavailable" and the verify proceeds exactly as before. The flag
 * travels on `deps` (the object this call already owns) so a caller that wants it does not have to
 * re-measure; `probe`/`fraction` are the same test seam every other dependency here uses.
 *
 * @param {object} o
 * @param {object} o.ctx   runner context (`root`, `cwd`)
 * @param {object} o.due   due facts (`target`, `tip`)
 * @param {string} o.jobId the run's id (`verify-<target>-<tip12>`)
 * @param {object} [o.deps] test seams: `censusProbe`, `censusFraction`
 * @returns {Promise<object|null>} the census, or `null` when the preflight itself could not run
 */
async function portPreflight({ ctx, due, jobId, deps = {} } = {}) {
  try {
    const census = await portCensus.runPortPreflight(ctx.root, { id: jobId, target: due.target, tip: due.tip }, {
      probe: deps.censusProbe, fraction: deps.censusFraction,
    });
    if (deps && typeof deps === 'object') deps.portStarved = census.starved === true;
    return census;
  } catch (error) {
    /* REPORT: a preflight that threw measured nothing. The run proceeds UNCHANGED, exactly as
       if the census did not exist; the error is on stderr, never on the run's verdict */
    process.stderr.write(`[verifier] port census unavailable: ${error && error.message}\n`);
    return null;
  }
}

/**
 * ADVANCE THE FENCE onto the probed tip — the fourth `advanceValidated`
 * call site named here. The ref move REUSES `merge-first.js#advanceValidated` (a CAS on
 * `refs/landing/validated/<target>`; a moved fence is left alone), but the seam INJECTS it: `merge-first.js`
 * — the module that owns the mover and already requires this one — passes it in as `deps.advance`, so this
 * module never requires `merge-first.js` back and the dependency runs one way only
 * (`merge-first.js → verifier-hold-probe.js`). A caller with no mover records nothing and returns `null`
 * (the caller runs the full gate — the legacy behaviour): never a throw, never a silently invented mover.
 * Records the `hold_probe` metric row with `reason: 'probe_green'` and the observation with
 * `advanced: true`, which CLEARS `holdIdentities`/`holdNewIdentities`/`holdUnprobed`/`probeAt`.
 */
function advanceFromProbe({ ctx, due, base, probe, jobId, deps }) {
  if (typeof deps.advance !== 'function') return null;
  // The REAL movement, never a hardcoded `true` — a CAS this probe lost must not
  // be recorded as an advance, and the observation below reads the live ref before writing either way.
  const { advanced, advancedAt } = deps.advance(ctx.cwd, due);
  // The advance row carries the probe's
  // own facts — `probeTip` (the tip the probe replayed at), `probeOutcome` (its verdict),
  // `probeHoldMs` (its wall clock in ms), and the fence movement itself (`advancedFrom` →
  // `advancedTo`). Without them the row says a probe ran but not WHERE, so the interval "last held
  // fix on main → `validated` covers it" cannot be computed from the metrics file alone. Data-only:
  // no field here is read by any decision.
  queue.recordVerifyMetric(ctx.root, {
    target: due.target, tip: due.tip, verdict: 'PASS', seconds: probe.seconds, base,
    identities: [], fence: 'hold_probe', reason: 'probe_green', advanced, previous: due.validated,
    probe: { results: probe.results },
    probeTip: probe.tip,
    probeOutcome: probe.verdict,
    probeHoldMs: Math.round(probe.seconds * 1000),
    advancedFrom: due.validated,
    advancedTo: probe.tip,
  });
  observeFence(ctx.root, ctx.cwd, due.target, {
    tip: due.tip, verdict: 'PASS', identities: [], advanced: Boolean(advanced), advancedAt, decision: 'hold_probe', decidedBy: jobId || null,
  });
  return { verdict: 'PASS', advanced: Boolean(advanced), tip: probe.tip, seconds: probe.seconds, base, identities: [], fence: 'hold_probe' };
}

/**
 * `runVerifier`'s ONE call, kept here because merge-first.js is at its 1500-line cap: read the
 * fence, probe when `probeApplies`, and — the advance rule — ADVANCE on a `clear` probe whose tip is inside the
 * window. Returns NULL when the caller must run the FULL gate: on an `inconclusive` probe, and on a
 * `still_red` probe too. A still-red probe is NEVER the verdict: it
 * settles the red early (fix request + quarantine, so fixes start in parallel) and names the failing
 * identities on stderr, then returns `null` so the caller runs the full gate, whose ONE verdict reports
 * every failure. The run's result object is returned ONLY for an advance (`{ …, advanced: true }`), which
 * already moved `refs/landing/validated/<target>` so no gate is needed. This module never writes a
 * `hold_probe` verify row on the still-red path (a `verdict:'FAIL'` row would be counted as a verifier
 * FAIL by `stats.js#verifyFrom`, which reads every `event:'verify'` row) and never writes a FAIL
 * observation — the probe is diagnostic.
 *
 * The ENVIRONMENT PREFLIGHT runs first (see `portPreflight`) — before this run's gate and
 * before the fence replay, so a starved box is known up front and one `port_census` row exists per
 * verify. It changes nothing this function returns.
 *
 * @param {object} o
 * @param {object} o.ctx   runner context (`root`, `cwd`)
 * @param {object} o.due   due facts (`target`, `tip`, `validated`, `config`)
 * @param {string} o.base  the run's base commit (recorded on the row)
 * @param {string} o.jobId the run's id (`verify-<target>-<tip12>`); the replay runs as `<jobId>-probe`
 * @param {object} [o.deps] test seams: `holdProbe` (replaces `probeHold`), `rerun`, `advance`
 *                          (the ref mover — `merge-first.js` injects its own `advanceValidated`),
 *                          `settleHold` (the still-red arm's settle — `merge-first.js` injects its own
 *                          `settleCulprit`; never required back, to keep the dependency one-way),
 *                          `censusProbe`, `now`
 * @returns {Promise<object|null>}
 */
async function holdBeforeGate({ ctx, due, base, jobId, deps = {} } = {}) {
  await portPreflight({ ctx, due, jobId, deps });
  const state = fenceStatus.readFenceState(ctx.root);
  // The same `deps.now` seam the probe's own budget reads, so the escalation bound is
  // measured on the caller's clock and a case can pin it.
  if (!probeApplies({ state, due, now: deps.now })) return null;
  const runProbe = typeof deps.holdProbe === 'function' ? deps.holdProbe : probeHold;
  // A distinct id from the run's own: the replay's worktree and log are `<jobId>-probe`, so a probe that
  // CLEARS cannot leave bytes in `<jobId>.log`, which the following gate's identity parse reads.
  const probe = await runProbe({ ctx, due, state, deps: { rerun: deps.rerun, jobId: `${jobId}-probe`, now: deps.now } });
  // PROOF MOVES THE FENCE. `mayAdvance` folds in the kill switch (`LAND_PROBE_ADVANCE`) and the
  // Commit window; `commitsBetween` measures the movement between the held tip and the probed tip.
  if (mayAdvance({ probe, state, commitsBetween: commitsBetween(ctx.cwd, state.tip, probe.tip) })) {
    return advanceFromProbe({ ctx, due, base, probe, jobId, deps });
  }
  if (probe.verdict !== 'still_red') return null;
  // THE PROBE NEVER REPLACES THE FULL VERIFY ON RED.
  // The `still_red` arm used to record a `hold_probe` FAIL row, re-state the hold and RETURN, so the
  // caller ran no gate — and a red was measured by a probe alone. It now SETTLES the red early (the fix
  // request and quarantine start in parallel) and names the failing identities on stderr, then returns
  // `null`: the caller runs the full gate, whose ONE verdict reports every failure.
  //
  // The settle is unchanged. The caller injects `settleHold`
  // (`merge-first.js#settleCulprit`) — this module must never require merge-first back (a cycle
  // `tools/dependency-lint.js` rejects), so the route is a seam, not an import. The identities are the
  // UNION of what the probe MEASURED red (`probe.failing`) and the rows of the verdict it replaces that
  // it could NOT measure green (`probe.unreplayable`) — canonical, failing first — passed IN because
  // no gate log exists on this path; `debt: true` forbids a revert. Uninjected (the pure unit tests, a
  // caller that owns settling elsewhere) the probe simply falls through to the gate.
  const verdictIdentities = unionIdentityKeys([probe.failing, probe.unreplayable]);
  if (typeof deps.settleHold === 'function') {
    try {
      await deps.settleHold({ ctx, due, base, jobId, identities: verdictIdentities, fence: 'hold_probe', debt: true });
    } catch (error) {
      /* REPORT: a settle is a side effect on the probe path, never a verdict about main */
      process.stderr.write(`[verifier] hold-probe settle failed for ${due && due.tip}: ${(error && error.message) || error}\n`);
    }
  }
  const named = probe.failing.length ? probe.failing.join(', ') : (probe.unreplayable || []).join(', ');
  process.stderr.write(`[verifier] hold probe: ${probe.failing.length} identit${probe.failing.length === 1 ? 'y is' : 'ies are'} still red at ${due && due.tip} — the full gate decides${named ? ` (${named})` : ''}\n`);
  return null;
}

module.exports = {
  holdProbeEnabled,
  holdProbeUnclassifiedEnabled,
  probeTimeoutMs,
  probeTotalMs,
  probeEscalationMs,
  advanceEnabled,
  reuseCommits,
  commitsBetween,
  mayAdvance,
  probeApplies,
  probeEscalated,
  probeIdentities,
  probeHold,
  portPreflight,
  holdBeforeGate,
};
