'use strict';

// The
// attachment reconciler -- ONE level-triggered ladder per (clientId, sessionId) attachment,
// replacing the scattered heal zoo with a single ordered decision: fence the
// epoch, converge geometry, fast-forward the keyframe, or -- only as a last resort -- tear the
// attachment down. Pure decision core: no timers, no sockets, no Date.now() defaults inside the
// tick path beyond the injected `now`. The caller (server.js) ticks it on the authority-report
// cadence and dispatches the returned action to the real effectors.
//
// Episode lifecycle: receipts/acks/paints never touch episode state -- that is the whole
// point (a `painted` receipt for an unrelated frame used to wipe the ack-stall
// heal-attempt counter, making the terminal fence unreachable). An episode OPENS only once a
// non-empty diff has persisted continuously for `episodeOpenMs`; it CLOSES only on an explicit
// empty-diff tick or a `noteDiffEmpty()` call.

// The rung order is fixed: fence-epoch < converge-geometry < fast-forward < teardown. A tick
// walks the order and fires the first rung whose condition holds AND is currently fireable
// (budget + jittered cooldown) -- so a rung stuck on cooldown does not block progress on a
// lower-priority rung that is ready.
const RUNGS = ['fence', 'geometry', 'fastForward', 'teardown'];

const DEFAULT_RUNG_BUDGET = Object.freeze({
  fence: Infinity, geometry: 3, fastForward: 3, teardown: 1,
});

// Private budget object -- the reconciler owns this instance exclusively; only `tick()` spends
// from it. The wiring splits off
// ack-stall autoheal sweep's own 'fastForward'-shaped effects into a SEPARATE private budget
// instance (see lib/attachment-reconciler-wiring.js's `getAckStallBudget`) -- the two used to
// share this one instance (one pool, two entry points), which let ack-stall activity alone spend
// this reconciler's budget down and trip its `lowerBudgetsExhausted` teardown escalation.
// `episodeReset()` is called by the reconciler when an episode closes (clean convergence) so a
// fresh episode starts with a fresh budget; it is deliberately NOT called on every tick, so a
// mid-episode budget exhaustion is real and drives the escalation to teardown.
function createRungBudget(limits = DEFAULT_RUNG_BUDGET) {
  const caps = { ...DEFAULT_RUNG_BUDGET, ...(limits || {}) };
  const spent = { fence: 0, geometry: 0, fastForward: 0, teardown: 0 };
  return {
    spend(rung) {
      if (!(rung in spent)) return 0;
      spent[rung] += 1;
      return spent[rung];
    },
    remaining(rung) {
      const cap = Number(caps[rung]);
      if (!(rung in spent)) return 0;
      if (cap === Infinity || !Number.isFinite(cap)) return Infinity;
      return Math.max(0, cap - spent[rung]);
    },
    episodeReset() {
      for (const rung of RUNGS) spent[rung] = 0;
    },
    // Observability only.
    snapshot() { return { ...spent }; },
  };
}

function _num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

// Diff vocabulary matches diffTerminalAuthority (lib/terminal-authority-divergence.js):
// epoch/phase/rows/cols/measurementId, plus 'seq-lag' for a delivered-but-unacked backlog and
// 'input-locked' (a past fix): a
// report where BOTH sides agree input is locked with zero field-level divergence is not a
// disagreement, but it is still a stuck mechanism worth remediating (the earlier site fed this
// straight to resolveWedgeRemediation, whose field list was always empty).
// The purely diff-driven reconciler would otherwise see an empty diff and never open an episode
// for it, orphaning that landed fix -- this synthetic field is how the wiring's
// `inputLockedWithoutDivergence` predicate (computed with the EXACT exclusions:
// readOnly / provider_prompt_unverified) reaches the ladder.
// `actual.recordEpoch === null` means there is no registry record to
// compare against (server.js permanently deletes it) -- an unknown truth is not a
// divergence, per the same rule diffTerminalAuthority already applies to its own null truths
// (lib/terminal-authority-divergence.js's `note()`: `if (s === null || c === null) return;`).
function _recordEpochKnown(actual) {
  return actual.recordEpoch !== null && actual.recordEpoch !== undefined;
}

// Same rule as `_recordEpochKnown`, second field. `actual.recordPhase
// === null` means there is no registry record to compare against (server.js:44744 permanently
// deletes it); an unknown truth is not a divergence, per the same rule diffTerminalAuthority
// already applies to its own null truths (lib/terminal-authority-divergence.js's `note()`:
// `if (s === null || c === null) return;`).
function _recordPhaseKnown(actual) {
  return actual.recordPhase !== null && actual.recordPhase !== undefined;
}

function _computeDiff(observed = {}, actual = {}) {
  const fields = [];
  if (_recordEpochKnown(actual) && _num(observed.activationEpoch) !== _num(actual.recordEpoch)) fields.push('epoch');
  if (_recordPhaseKnown(actual) && String(observed.activationPhase || '') !== String(actual.recordPhase || '')) fields.push('phase');
  if (_num(observed.viewportRows) !== _num(actual.mirrorRows)) fields.push('rows');
  if (_num(observed.viewportCols) !== _num(actual.mirrorCols)) fields.push('cols');
  if (_num(observed.measurementId) !== _num(actual.leaseMeasurementId)) fields.push('measurementId');
  const seqLag = Math.max(0, _num(actual.deliveredSeq) - _num(observed.ackedSeq));
  if (seqLag > 0) fields.push('seq-lag');
  if (observed.inputLockedWithoutDivergence === true) fields.push('input-locked');
  return { fields, seqLag, empty: fields.length === 0 };
}

function _hasGeometryDivergence(fields) {
  return fields.includes('rows') || fields.includes('cols') || fields.includes('measurementId');
}

// Rung 4 (teardown) preconditions
// -- "a corroborated last resort", not any 45s-persisting diff. Every precondition here DEFERS
// (episode stays open, budget not spent, lower rungs keep working) rather than resetting the
// episode; only `diff.empty` (handled above, unchanged) ever resets it.
const DEFAULT_TEARDOWN_HOLD_DOWN_MS = 600_000; // 10 min, matches attachment-teardown.js's
// own DEFAULT_BUDGET_WINDOW_MS -- two independent throttles, same order of magnitude on purpose.
const DEFAULT_TRANSPORT_EVIDENCE_VETO_MS = 10_000;

function createAttachmentReconciler({
  now = Date.now,
  episodeOpenMs = 10_000,
  rungBudget = DEFAULT_RUNG_BUDGET,
  rungCooldownMs = 5_000,
  teardownAtMs = 45_000,
  rng = Math.random,
  budget: injectedBudget = null,
  // Rung 4 admissible only while the CURRENT report is wedged (inputLocked && ptyAlive &&
  // divergences.length > 0 -- lib/terminal-authority-divergence.js:47). The wiring computes this
  // per report and threads it through tick()'s `wedged` field; this module never re-derives it.
  teardownRequiresWedged = true,
  // The episode must contain >=1 authority-verdict acked by the client, AND the diff must
  // have persisted past one further report cycle after that ack was first observed. See
  // `_convergeAckObservedThisTick` below for the exact serial arithmetic.
  teardownRequiresConvergeAck = true,
  // Skip (defer, no budget spent) if application bytes were received from this client
  // within this window -- fresh transport evidence contradicts "the socket is dead/wedged".
  transportEvidenceVetoMs = DEFAULT_TRANSPORT_EVIDENCE_VETO_MS,
  // At most one REAL teardown per session per this window. Read-only here (`lastAt`) --
  // the write (`record`) happens where the teardown actually executes
  // (lib/attachment-teardown.js), after this module has already returned its decision. Injected
  // as a small { lastAt(sessionId) } interface, "owned by the wiring" (shared across every
  // per-(clientId,sessionId) reconciler instance for the same session, since hold-down is a
  // SESSION-scoped throttle, not a per-attachment one).
  teardownHoldDownMs = DEFAULT_TEARDOWN_HOLD_DOWN_MS,
  holdDownRegistry = null,
} = {}) {
  const budget = injectedBudget || createRungBudget(rungBudget);

  let episodeId = 0;
  let episodeOpen = false;
  let openedAt = 0;
  // `null` sentinel for "no run in progress" -- NOT 0/falsy, since a caller's clock (or a test's
  // synthetic clock) legitimately starts at timestamp 0, and a falsy check would treat that
  // genuine first tick as "unset" forever, re-arming the persistence window on every tick
  // (caught by this module's own new 'input-locked' test using a clock starting at 0).
  let diffPersistingSince = null; // when the CURRENT non-empty diff run started (pre-episode)
  let rungAttempts = { fence: 0, geometry: 0, fastForward: 0, teardown: 0 };
  let lastActionAt = 0;
  const rungLastFiredAt = { fence: null, geometry: null, fastForward: null, teardown: null };
  // Bookkeeping, reset with the episode (see _closeEpisode below).
  let episodeOpeningVerdictSerial = 0; // lastEmittedSerial snapshot at the tick the episode opened
  let convergeAckFirstObservedAt = null; // `t` of the first tick where an in-episode ack was seen

  function _jitteredCooldown() {
    // +/-20% jitter, injectable via `rng` for deterministic tests.
    const jitter = 1 + ((rng() * 2 - 1) * 0.2);
    return Math.max(0, rungCooldownMs * jitter);
  }

  function _fireable(rung, t) {
    if (budget.remaining(rung) <= 0) return false;
    const last = rungLastFiredAt[rung];
    if (last !== null && (t - last) < _jitteredCooldown()) return false;
    return true;
  }

  function _fire(rung, t, action, reason, detail) {
    budget.spend(rung);
    rungLastFiredAt[rung] = t;
    rungAttempts[rung] += 1;
    lastActionAt = t;
    return { action, episodeId, rung: RUNGS.indexOf(rung) + 1, reason, detail: detail || {} };
  }

  function _closeEpisode() {
    const wasOpen = episodeOpen;
    episodeOpen = false;
    diffPersistingSince = null;
    episodeOpeningVerdictSerial = 0;
    convergeAckFirstObservedAt = null;
    if (wasOpen) {
      rungAttempts = { fence: 0, geometry: 0, fastForward: 0, teardown: 0 };
      budget.episodeReset();
    }
  }

  function noteDiffEmpty() {
    _closeEpisode();
  }

  // read-only hold-down check. `holdDownRegistry.lastAt(sessionId)` returns the timestamp
  // of the last REAL teardown execution for this session (recorded in
  // lib/attachment-teardown.js, after this module returns 'teardown'), or a nullish value if
  // none. No registry injected -> never active (back-compat default: fresh every time).
  function _holdDownActive(t, sessionId) {
    if (!holdDownRegistry || typeof holdDownRegistry.lastAt !== 'function') return false;
    const raw = holdDownRegistry.lastAt(sessionId);
    // `null`/`undefined` sentinel for "no recorded teardown" -- NOT a `<= 0` check, since a
    // synthetic test clock (or a real one, briefly, near epoch) can legitimately produce a
    // negative or zero `t - windowMs` timestamp (same reasoning as `diffPersistingSince` above).
    if (raw === null || raw === undefined) return false;
    const last = Number(raw);
    if (!Number.isFinite(last)) return false;
    return (t - last) < teardownHoldDownMs;
  }

  function tick({
    observed = {}, actual = {}, wedged = false, verdictAck = {}, lastClientMessageAgeMs = Infinity,
    sessionId = null,
  } = {}) {
    const t = now();
    const diff = _computeDiff(observed, actual);

    if (diff.empty) {
      _closeEpisode();
      return { action: 'none', episodeId, rung: 0, reason: 'diff-empty', detail: {} };
    }

    if (!episodeOpen) {
      if (diffPersistingSince === null) diffPersistingSince = t;
      if (t - diffPersistingSince < episodeOpenMs) {
        return {
          action: 'none', episodeId, rung: 0, reason: 'below-episode-open-threshold',
          detail: { fields: diff.fields },
        };
      }
      episodeOpen = true;
      episodeId += 1;
      openedAt = t;
      episodeOpeningVerdictSerial = _num(verdictAck.lastEmittedSerial);
    }

    // A verdict is "emitted within this episode" once its serial exceeds the snapshot taken
    // when the episode opened. `lastAckSerial` climbing past that baseline is proof the client
    // acked (at least) one in-episode verdict. `convergeAckFirstObservedAt` latches the FIRST tick
    // this became true; the "one further report cycle" requirement is satisfied only once
    // a STRICTLY LATER tick observes the same (or a still-non-empty diff) condition.
    const lastAckSerial = _num(verdictAck.lastAckSerial);
    if (lastAckSerial > episodeOpeningVerdictSerial && convergeAckFirstObservedAt === null) {
      convergeAckFirstObservedAt = t;
    }
    const convergeAckSatisfied = convergeAckFirstObservedAt !== null && t > convergeAckFirstObservedAt;

    const episodeAgeMs = t - openedAt;
    const lowerBudgetsExhausted = budget.remaining('fence') <= 0
      && budget.remaining('geometry') <= 0
      && budget.remaining('fastForward') <= 0;

    if (episodeAgeMs >= teardownAtMs || lowerBudgetsExhausted) {
      const teardownReason = episodeAgeMs >= teardownAtMs ? 'episode-age' : 'lower-rungs-exhausted';
      // Every precondition below DEFERS -- returns 'none' without spending budget or
      // touching episode/rung state, so a lower rung stays free to keep working and a later tick
      // can still reach teardown once the precondition clears.
      if (teardownRequiresWedged && wedged !== true) {
        return {
          action: 'none', episodeId, rung: 4, reason: 'teardown-veto-not-wedged',
          detail: { episodeAgeMs, fields: diff.fields },
        };
      }
      if (teardownRequiresConvergeAck && !convergeAckSatisfied) {
        return {
          action: 'none', episodeId, rung: 4, reason: 'teardown-veto-no-converge-ack',
          detail: { episodeAgeMs, fields: diff.fields },
        };
      }
      // `_num()` coerces non-finite input to 0 (fine for the diff vocabulary, WRONG here: the
      // "no data" default is +Infinity -- "never veto" -- and `_num` would turn that into 0, "just
      // arrived", the single most vetoing value possible). Read it directly instead.
      const messageAgeMs = Number.isFinite(Number(lastClientMessageAgeMs)) ? Number(lastClientMessageAgeMs) : Infinity;
      if (transportEvidenceVetoMs > 0 && messageAgeMs < transportEvidenceVetoMs) {
        return {
          action: 'none', episodeId, rung: 4, reason: 'teardown-veto-transport-evidence',
          detail: { episodeAgeMs, fields: diff.fields, lastClientMessageAgeMs: messageAgeMs },
        };
      }
      // Every real precondition passed -- a genuine teardown candidate. If this SESSION
      // already spent a real teardown inside the hold-down window, downgrade to the tier-3
      // reload-nudge path instead of a second close (the wiring dispatches the actual nudge; this
      // module only decides and reports).
      if (_holdDownActive(t, sessionId)) {
        if (_fireable('teardown', t)) {
          return _fire('teardown', t, 'teardown-downgraded', 'hold-down-active',
            { episodeAgeMs, fields: diff.fields, rungAttempts: { ...rungAttempts } });
        }
        return {
          action: 'none', episodeId, rung: 4, reason: 'teardown-downgrade-cooldown',
          detail: { episodeAgeMs, fields: diff.fields },
        };
      }
      if (_fireable('teardown', t)) {
        return _fire('teardown', t, 'teardown', teardownReason,
          { episodeAgeMs, fields: diff.fields, rungAttempts: { ...rungAttempts } });
      }
      return {
        action: 'none', episodeId, rung: 4, reason: 'teardown-cooldown-or-exhausted',
        detail: { episodeAgeMs, fields: diff.fields },
      };
    }

    // Rung 1: fence-epoch — the client has advanced past the server's registry record.
    // never fireable when the record itself is unknown (`recordEpoch === null`) -- there is no
    // truth to be "ahead of" yet.
    if (_recordEpochKnown(actual) && _num(observed.activationEpoch) > _num(actual.recordEpoch)) {
      if (_fireable('fence', t)) {
        return _fire('fence', t, 'fence-epoch', 'client-epoch-ahead', {
          observedEpoch: _num(observed.activationEpoch), recordEpoch: _num(actual.recordEpoch),
        });
      }
    }

    // Rung 2: converge-geometry — grid facts disagree.
    if (_hasGeometryDivergence(diff.fields)) {
      if (_fireable('geometry', t)) {
        return _fire('geometry', t, 'converge-geometry', 'grid-divergence', {
          fields: diff.fields.filter((f) => f === 'rows' || f === 'cols' || f === 'measurementId'),
        });
      }
    }

    // Rung 3: fast-forward — seq is stalled, phase split-brain persists once 1+2 are either
    // inapplicable (checked above and did not hold) or already tried this tick (on cooldown), OR
    // both sides agree input is locked with no other divergence at all
    // -- the wiring's fast-forward dispatch recognizes the 'input-locked' reason and routes it to
    // wedge remediation (the earlier agree-but-locked remediation), not the
    // keyframe effector, since there is no grid/seq state to fast-forward.
    const phaseSplit = diff.fields.includes('phase');
    const inputLockedOnly = diff.fields.includes('input-locked');
    if (diff.seqLag > 0 || phaseSplit || inputLockedOnly) {
      if (_fireable('fastForward', t)) {
        const reason = diff.seqLag > 0 ? 'seq-stalled' : phaseSplit ? 'phase-split-brain' : 'input-locked';
        return _fire('fastForward', t, 'fast-forward', reason, {
          seqLag: diff.seqLag, phaseSplit, inputLockedOnly,
        });
      }
    }

    return {
      action: 'none', episodeId, rung: 0, reason: 'no-fireable-rung',
      detail: { fields: diff.fields, seqLag: diff.seqLag },
    };
  }

  function state() {
    return {
      episodeId, openedAt, rungAttempts: { ...rungAttempts }, lastActionAt,
    };
  }

  return { tick, noteDiffEmpty, state, budget: () => budget };
}

module.exports = {
  createAttachmentReconciler, createRungBudget, DEFAULT_RUNG_BUDGET,
  DEFAULT_TEARDOWN_HOLD_DOWN_MS, DEFAULT_TRANSPORT_EVIDENCE_VETO_MS,
};
