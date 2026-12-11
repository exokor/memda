// The fence's PURE decision: "does this verifier result move
// refs/landing/validated/<target>?" and, when it does not, why. No repository, gate or clock is read, so
// the whole truth table is testable; merge-first.js re-exports all four names unchanged.
'use strict';

const triage = require('./triage');
const { loadAttributedEnabled } = require('./config');
const { intFlag } = require('../env-flags');
// The layout-spelling normalization between a RUN identity and a QUARANTINE-LEDGER row — both
// repo-relative, mapped to ONE canonical token per moved project (so the two spellings of the SAME project
// agree, and two DIFFERENT projects never do). Pure (string math only), so this module keeps its
// no-repository, no-clock property.
const { normalizeIdentity } = require('./quarantine-identity');

// The ACCOUNTED-RED cap, the replacement
// for the published-debt cap. Default-ON in source, read per call through the sanctioned accessor —
// never a plist, `.env` or `.ctm.json` key. `owned` counts the accounted identities NOT covered by the
// quarantine ledger (debt + fix-request): a run that is green modulo its own ledger is uncapped (a row is
// active only while in-date, owner-labelled and evidenced — `tools/quarantine-lib.js`), while the
// queue-owned reds are bounded at 2× the largest non-storm run on record.
const FENCE_ACCOUNTED_MAX_DEFAULT = 24;

function fenceAccountedMax() {
  return intFlag('LAND_FENCE_ACCOUNTED_MAX', FENCE_ACCOUNTED_MAX_DEFAULT);
}

// V is what origin may publish, so a red in a
// PUBLICATION-UNSAFE phase holds the fence whatever else certifies the run — base-red at V, published
// debt, an active quarantine row: none of them makes a leak publishable. Incident: a
// run logged `[privacy] verdict leak` and the fence still moved
// (`advance_no_new`), because a privacy finding is keyed by FILE, `triage` classifies lints by COMMAND,
// so the finding was never "new", and it covered the privacy phase for `hasUncoveredPhase`.
const PUBLICATION_UNSAFE_PHASES = Object.freeze(['privacy']);

/**
 * "does this result move the fence?" PURE, so the truth table is testable without a
 * repository, a gate or a clock:
 *
 *   PASS                                       -> 'advance'        (today's rule, unchanged)
 *   FAIL, V exists, no identity is new vs V     -> 'advance_no_new' (main's debt, not this tip's)
 *   FAIL, every NEW identity is ACCOUNTED and
 *     the non-quarantine accounted count is
 *     <= LAND_FENCE_ACCOUNTED_MAX               -> 'advance_accounted' (the queue
 *                                                   already owns every red this run named — a mix of
 *                                                   quarantine, open main-red debt and open fix-requests)
 *   FAIL with an UNACCOUNTED new identity       -> 'hold' / new_failure
 *   FAIL whose owned (non-quarantine) accounted
 *     identities exceed the cap                 -> 'hold' / accounted_over_cap
 *   FAIL with no V, or the no-new-failures flag off
 *   FAIL nobody classified (an unmeasured run)  -> 'hold'
 *   FAIL whose run attributed the kill to host load -> 'hold_load'  (never advances)
 *   FAIL naming an UNCOVERED failing PHASE      -> 'hold'           (never advances, not flag-gated)
 *   INCONCLUSIVE / ERROR                        -> 'hold'           (never advances)
 *
 * `newIdentities` is the classified subset (`null` = not measured, which is not the same as empty);
 * `identities` is read for `loadAttributed` (a bare key string carries none) and for an
 * uncovered `phase` identity (a failing phase that names no test/lint file in that phase, in
 * either the object or the `kind\0phase\0key` shape). Flags are read per call
 * (`LAND_NO_NEW_FAILURES=0` = PASS-only, `LAND_LOAD_ATTRIBUTED=0` = the pre-load-attribution table). The
 * uncovered-phase hold is deliberately NOT behind `LAND_LOAD_ATTRIBUTED`: the flag restores the
 * load-attribution table, and the uncovered phase hold is a fix, not a switch.
 *
 * `publishedDebt` (the parameter name is kept) is a `Map<identityKey, record>` of the
 * OPEN main-red ledger entries, read WITHOUT the at-or-before-V bound (`fence-debt.js#readOpenDebt`).
 * `null`/absent covers nothing. `ledgerCovered`/`headLedgerCovered` are the NORMALIZED
 * identities the ACTIVE quarantine ledger covers at the verified tip and at main's current head
 * (`quarantine-identity.js`); `openFixRequests` is a `Map<normalizedKey, requestId>` of
 * the OPEN fix-requests' units. All four are read by `accountFor`; `null`/absent covers nothing. The
 * accounted branch sits AFTER `hasUncoveredPhase`, so it can never rescue an unattributable or
 * load-attributed red. The quarantine ledger needs no cap of its own: a row is active only while it is
 * in-date, owner-labelled and evidenced, and it expires after 7 days (`tools/quarantine-lib.js`).
 *
 * `triageSkipped` (triage-budget fix): `true` ONLY when the base
 * classification was skipped because the failing-file count exceeded `triage.maxFiles` (`merge-first.js`
 * passes `triageBudgetSkipped(classified)`). The accounted rule is then run over the run's own failing
 * set (`identities`) instead of the absent classification — see `accountedRuleSet` for the granularity.
 * A skip for any OTHER reason (unmeasured, infra, a stopped/off rerun) must NOT set this, so it keeps
 * its null-classification hold.
 *
 * `accountedRuleSet` is exported for `merge-first.js` to record the SAME rows it
 * decided on in the fence-state `accounted` field.
 */
function fenceDecision({ verdict, identities = null, newIdentities: introduced = null, validated = null, publishedDebt = null, ledgerCovered = null, headLedgerCovered = null, openFixRequests = null, triageSkipped = false } = {}) {
  if (verdict === 'PASS') return 'advance';
  if (verdict !== 'FAIL') return 'hold';
  if (!triage.noNewFailuresEnabled()) return 'hold';
  if (!validated) return 'hold';
  // A FAIL that names no failure is UNATTRIBUTABLE (no parseable identity in this run's own bytes):
  // nothing proves it is main's old debt, so it never moves the fence.
  if (!Array.isArray(identities) || identities.length === 0) return 'hold';
  // A load-attributed identity is not proven base-red debt; decided first, so it never advances.
  if (hasLoadAttributed(identities)) return 'hold_load';
  // A publication-unsafe red holds, above every advance branch (never flag-gated).
  if (hasPublicationUnsafe(identities)) return 'hold';
  // (verify-main-0000): a FAIL whose ONLY failed phase is `deps` proved nothing
  // about the code — the gate's dependency preflight (tools/test-gate.sh's deps phase, exit 76) met a
  // train tree whose borrowed install disagreed with its own manifest. It is ENVIRONMENT, so it holds
  // (never advances V) and is named below; kept ABOVE `hasUncoveredPhase`, which would otherwise call
  // the same run `unclassified_fail`. See `hasDepsOnlyFail`.
  if (hasDepsOnlyFail(identities)) return 'hold';
  // An UNCOVERED phase identity is a failing phase that names no test and no lint file in that
  // phase — `triageFailures` has nothing to prove base-red there, so it can never appear in
  // `newIdentities`, and `advance_no_new` would certify the tip on main's debt while that phase is
  // genuinely red. Held, exactly like an unmeasured run. KEPT ABOVE the accounted branch, so coverage
  // can never rescue a red nobody attributed.
  if (hasUncoveredPhase(identities)) return 'hold';
  // The set the accounted rule reads (see `accountedRuleSet`): the classified-new identities normally,
  // or — on a triage-BUDGET skip — the run's own failing set, phase markers dropped.
  const accounted = accountedRuleSet({ introduced, identities, triageSkipped });
  // The run named NEW reds. It advances iff EVERY one is ACCOUNTED — covered by an
  // active quarantine row (at the tip or at main's head), named by an open main-red record, or named by
  // an open fix-request — and its OWNED (non-quarantine) accounted count is within the cap. One
  // unaccounted identity holds the whole run; over the cap holds too.
  if (accounted && accounted.length) {
    const { unaccounted, owned } = accountFor(accounted, { ledgerCovered, headLedgerCovered, openDebt: publishedDebt, openFixRequests });
    if (unaccounted.length) return 'hold';
    if (owned > fenceAccountedMax()) return 'hold';
    return 'advance_accounted';
  }
  // And every named failure must be PROVEN base-red at V: without the base classification there is
  // no "no new failures" claim to act on.
  if (!accounted) return 'hold';
  return 'advance_no_new';
}

/**
 * Split the classified-new identities into the ACCOUNTED and the unaccounted.
 * PURE — no repository, no clock.
 *
 * An identity is accounted when ANY of the four sources covers it, in this preference order (the first
 * hit wins, so an identity covered by more than one carries its strongest provenance):
 *   1. quarantine      — `ledgerCovered` or `headLedgerCovered` holds its NORMALIZED key;
 *   2. debt            — `openDebt` names its identity key in EITHER spelling (`identityKeyOf`, the
 *                        run's own `kind\0phase\0key`, or `normalizeIdentity`, the phase-less
 *                        `test\0\0<file>` the main-red writer mints);
 *   3. fix_request     — `openFixRequests` maps its normalized key to a request id.
 * `null`/absent inputs cover nothing (an unread source can never advance the fence). `owned` is the
 * accounted count NOT covered by quarantine — the number `LAND_FENCE_ACCOUNTED_MAX` bounds.
 *
 * @param {Array<object|string>} introduced the classified-new identities
 * @param {{ledgerCovered?: Set<string>|null, headLedgerCovered?: Set<string>|null,
 *          openDebt?: Map<string, object>|null, openFixRequests?: Map<string, string>|null}} [sources]
 * @returns {{accounted: Array<{identity: string, by: string, ref: string|null}>, unaccounted: string[],
 *           owned: number}}
 */
function accountFor(introduced, { ledgerCovered = null, headLedgerCovered = null, openDebt = null, openFixRequests = null } = {}) {
  const quarantine = new Set();
  for (const source of [ledgerCovered, headLedgerCovered]) {
    if (source instanceof Set) for (const key of source) quarantine.add(key);
  }
  const debt = openDebt instanceof Map ? openDebt : null;
  const requests = openFixRequests instanceof Map ? openFixRequests : null;
  const accounted = [];
  const unaccounted = [];
  for (const identity of Array.isArray(introduced) ? introduced : []) {
    const key = identityKeyOf(identity);
    const normalized = normalizeIdentity(identity);
    if (quarantine.has(normalized)) {
      accounted.push({ identity: key, by: 'quarantine', ref: normalized });
      continue;
    }
    const debtKey = debt ? (debt.has(key) ? key : (debt.has(normalized) ? normalized : null)) : null;
    if (debtKey !== null) {
      accounted.push({ identity: key, by: 'debt', ref: debtKey });
      continue;
    }
    if (requests && requests.has(normalized)) {
      accounted.push({ identity: key, by: 'fix_request', ref: requests.get(normalized) });
      continue;
    }
    unaccounted.push(key);
  }
  return { accounted, unaccounted, owned: accounted.filter((row) => row.by !== 'quarantine').length };
}

/**
 * The set `accountFor` reads (the accounted rule, extended by the triage-budget fix). Normally the
 * CLASSIFIED-new identities (`introduced`). On a triage BUDGET skip the base classification was NOT
 * MADE (`introduced` is `null`), but the accounted rule is a lookup against the open fix-requests /
 * active quarantine rows / open main-red debt — never against triage — so the run's own failing set
 * (`identities`, `identitySet`) stands in, at the SAME granularity the normal path uses.
 *
 * GRANULARITY: `identitySet`'s `test` identities are file-level (`key` is the file path; a failing case
 * rides `reason`, never the key — `failure-identity.js#identitiesFromLog`), exactly the shape
 * `newIdentities` builds, so the two sets are compared the same way. A `phase` identity is DROPPED: it
 * is a marker the branch above (`hasUncoveredPhase`) already decided, `accountFor` can never cover one
 * (`normalizeIdentity` returns a non-`test` key verbatim), and the normal path's classified set never
 * carries one — so dropping it keeps the behavior UNCHANGED rather than inventing a new granularity.
 * PURE.
 *
 * @param {{introduced?: Array<object|string>|null, identities?: Array<object|string>|null, triageSkipped?: boolean}} [o]
 * @returns {Array<object|string>|null} the set for `accountFor`, or `null` when no set was measured
 *   (a `null`/absent classification with no skip, or a skip whose identity set is empty)
 */
function accountedRuleSet({ introduced = null, identities = null, triageSkipped = false } = {}) {
  if (triageSkipped) {
    const failing = (Array.isArray(identities) ? identities : []).filter((identity) => fieldsOf(identity).kind !== 'phase');
    return failing.length ? failing : null;
  }
  return Array.isArray(introduced) ? introduced : null;
}

/**
 * Was THIS run's base classification SKIPPED for the BUDGET (`triage.js`'s
 * `'<n> failing files > triage.maxFiles <m>'` — the one skip that also fills `unresolvedFailing`)?
 *
 * Every OTHER skip reason `triage.triageFailures` can set (`'landing.triage.maxFiles is 0 (the base
 * rerun is off)'`, an unreadable log, `'the gate log named no test file'`, a lint rerun that could not
 * run, a stopped rerun, a rerun that FAILED) still leaves `unresolvedFailing` empty, so it keeps its
 * existing null-classification hold — only the budget skip may reach the accounted rule. PURE.
 *
 * @param {object|null} classified `classifiedNewIdentities`'s return (`{triaged, identities, base}`)
 * @returns {boolean}
 */
function triageBudgetSkipped(classified) {
  const triaged = classified && classified.triaged;
  if (!triaged || !triaged.skipped) return false;
  return Array.isArray(triaged.unresolvedFailing) && triaged.unresolvedFailing.length > 0;
}

// The `kind\0phase\0key` an identity is keyed by, mirroring `fieldsOf`'s two accepted shapes.
function identityKeyOf(identity) {
  if (typeof identity === 'string') return identity;
  const { kind, phase } = fieldsOf(identity);
  const key = identity && typeof identity === 'object' && typeof identity.key === 'string' ? identity.key : '';
  return `${kind}\u0000${phase}\u0000${key}`;
}

// SOME identity loadAttributed; a key string never is.
function hasLoadAttributed(identities) {
  if (!loadAttributedEnabled()) return false;
  return identities.some((identity) => Boolean(identity && typeof identity === 'object' && identity.loadAttributed));
}

// Is there a phase identity NOTHING in this run covers? A phase identity names a gate phase
// that failed (`[test-gate] failing: phase=…`, failure-identity.js's FAILING_PHASE — and `tools/test-gate.sh`
// prints that line for the first phase whose rc is a terminal FAIL on EVERY failing run). It is
// COVERED when the same run also names a test or lint identity IN THAT SAME PHASE: then the phase
// failed on files `triageFailures` can re-run and prove base-red, and the ordinary base-red claim
// already governs them. An UNCOVERED phase identity is a failure with no provable file behind it — one
// live shape, `phase\0export-layout\0export-layout` beside a `root-selected` test — and it holds.
// A blanket "any phase identity holds" would be wrong: it would make `advance_no_new` unreachable,
// since every failing gate names its failing phase.
// Both shapes are read: the identity object (`{kind, phase}`, the decision's call site) and the
// `identityKey` string (`kind\0phase\0key`, failure-identity.js).
// SOME identity (a `phase` or a `lint` identity, either shape) names a publication-unsafe phase.
function hasPublicationUnsafe(identities) {
  return identities.some((identity) => PUBLICATION_UNSAFE_PHASES.includes(fieldsOf(identity).phase));
}

// (verify-main-0000): does this FAIL name the gate's DEPENDENCY PREFLIGHT and
// nothing else? The `deps` phase (tools/test-gate.sh) runs tools/deps-doctor.js's check --tree BEFORE
// any test; a FAIL there (exit 76) is an environment/hygiene failure (a train tree whose borrowed
// install disagrees with the tree's own manifest), never a red a test proved. The run's ONLY failing
// phase must be `deps`, and it must be a PHASE identity (a test/lint identity carries a phase too, and
// a code red in any phase must not be waved through as environment) — so a run that failed `deps`
// beside anything else is not this shape and keeps its ordinary hold.
const DEPS_PHASE = 'deps';

function hasDepsOnlyFail(identities) {
  const list = Array.isArray(identities) ? identities : [];
  if (list.length === 0) return false;
  return list.every((identity) => {
    const { kind, phase } = fieldsOf(identity);
    return kind === 'phase' && phase === DEPS_PHASE;
  });
}

function hasUncoveredPhase(identities) {
  const covered = new Set();
  for (const identity of identities) {
    const { kind, phase } = fieldsOf(identity);
    if (kind !== 'phase') covered.add(phase);
  }
  return identities.some((identity) => {
    const { kind, phase } = fieldsOf(identity);
    return kind === 'phase' && !covered.has(phase);
  });
}

// The `kind`/`phase` an identity carries, in either shape it reaches this module: `kind\0phase\0key`.
function fieldsOf(identity) {
  if (typeof identity === 'string') {
    const [kind = '', phase = ''] = identity.split('\u0000');
    return { kind, phase };
  }
  return { kind: (identity && identity.kind) || '', phase: (identity && identity.phase) || '' };
}

// WHY the fence held — the same branch order as `fenceDecision`, and null when it advanced
// (null on EVERY advance word: `advance_no_new` and `advance_accounted`).
// `published_debt_over_cap` stays in the frozen list (old fence-state.json rows still parse) but is no
// longer returned — `accounted_over_cap` is its replacement.
const FENCE_HOLD_REASONS = Object.freeze(['inconclusive', 'no_new_failures_off', 'no_validated_base', 'unclassified_fail', 'deps_env', 'new_failure', 'load_attributed', 'published_debt_over_cap', 'accounted_over_cap', 'publication_unsafe']);
function fenceHoldReason({ verdict, identities = null, newIdentities: introduced = null, validated = null, publishedDebt = null, ledgerCovered = null, headLedgerCovered = null, openFixRequests = null, triageSkipped = false } = {}) {
  if (verdict === 'PASS') return null;
  if (verdict !== 'FAIL') return 'inconclusive';
  if (!triage.noNewFailuresEnabled()) return 'no_new_failures_off';
  if (!validated) return 'no_validated_base';
  if (!Array.isArray(identities) || !identities.length) return 'unclassified_fail';
  // Same branch position as fenceDecision, so null exactly on an advance.
  if (hasLoadAttributed(identities)) return 'load_attributed';
  // Same branch position as fenceDecision.
  if (hasPublicationUnsafe(identities)) return 'publication_unsafe';
  // same branch position as `fenceDecision`'s deps-only branch — a FAIL whose only failed
  // phase is `deps` names the gate's dependency preflight, not a red (see `hasDepsOnlyFail`).
  if (hasDepsOnlyFail(identities)) return 'deps_env';
  // Same branch position as fenceDecision, and the same word the identity-less hold already
  // uses — the run NAMED a failing phase and nothing proved it.
  if (hasUncoveredPhase(identities)) return 'unclassified_fail';
  // The accounted branch, in the same position as `fenceDecision`'s — a null reason
  // exactly when that call returns `advance_accounted`, `new_failure` for the one identity nothing
  // accounts for, and `accounted_over_cap` when the queue-owned count is over `LAND_FENCE_ACCOUNTED_MAX`.
  const accounted = accountedRuleSet({ introduced, identities, triageSkipped });
  if (accounted && accounted.length) {
    const { unaccounted, owned } = accountFor(accounted, { ledgerCovered, headLedgerCovered, openDebt: publishedDebt, openFixRequests });
    if (unaccounted.length) return 'new_failure';
    if (owned > fenceAccountedMax()) return 'accounted_over_cap';
    return null;
  }
  return accounted ? null : 'new_failure';
}

module.exports = { fenceDecision, fenceHoldReason, accountFor, accountedRuleSet, triageBudgetSkipped, hasLoadAttributed, hasPublicationUnsafe, hasDepsOnlyFail, PUBLICATION_UNSAFE_PHASES, DEPS_PHASE, FENCE_HOLD_REASONS, FENCE_ACCOUNTED_MAX_DEFAULT, fenceAccountedMax };
