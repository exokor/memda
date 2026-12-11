'use strict';

// The durable-deny sibling of approval-agent.js's allow lane.
// Extracted to its own file (rather than growing approval-agent.js in place)
// per this repo's extraction-seam convention (see packages/ctm/CLAUDE.md
// "Extraction seams" — server.js's api-router/ws-router pattern; the
// file-size ratchet freezes approval-agent.js's line-count ceiling, so new
// logic of this size belongs in a new module, not inline growth).
//
// Occurrence 1 escalates a Pending card exactly as the generic ask path AND
// presses codex's own durable-deny option (when the parsed prompt surfaced
// one); occurrence >= 2 presses only, with at most one aggregate Pending
// card per RESCUE_ESCALATE_COOLDOWN_MS (owned by the deny-escalation handler
// server.js registers — mirrors the allow lane's repeat-escalation
// handler wiring, kept as a SEPARATE handler/lane).
// Never presses an allow/persist-allow option: _optionIndexForDurableDeny
// (providers/codex.js) only ever returns a 'deny'/'deny-future'-scoped
// index, or -1 (escalate-only, no keystroke).

let _approvalDenyEscalationHandler = null;

function setApprovalDenyEscalationHandler(fn) {
  _approvalDenyEscalationHandler = typeof fn === 'function' ? fn : null;
}

// Default ON in source; decidedBy==='user-deny' only from
// an exact user-created deny perm rule (blocklist/heuristic/verifier/posture
// asks use other decidedBy values and are unaffected). Never folds into the
// Allow lane's decidedBy gate.
const APPROVAL_DURABLE_DENY_ENABLED = require('./env-flags').boolFlag('CTM_APPROVAL_DURABLE_DENY', true);
function isDurableCodexDenyLane(kernelDecision, providerId, context) {
  return APPROVAL_DURABLE_DENY_ENABLED
    && kernelDecision.decidedBy === 'user-deny'
    && (providerId === 'codex' || context.providerId === 'codex')
    && context.toolName === 'Network';
}

// `deps` supplies every approval-agent.js collaborator this lane needs, so
// this module has no direct require on approval-agent.js (avoids a cycle) and
// stays independently testable.
function createDurableDenyLane(deps) {
  const {
    dbModule, getProvider, getRepeatApprovalState,
    scheduleRescueAttempt, recordAdmission,
    breaker, windowMs,
  } = deps;

  // Returns `undefined` when this attempt isn't a durable-deny case at all
  // (caller falls through to its generic ask/escalate path), else the
  // boolean `handled` result of running the lane. Folding the gate check in
  // here (rather than a separate exported predicate + if-block at the call
  // site) keeps approval-agent.js's integration to a single call.
  async function handleDurableDenyLane({
    sessionId, session, context, interaction, kernelDecision, providerId, broadcastFn,
    headlessWorker, groupKey, commandSummary, displayLabel, commandSignature, options,
  }) {
    if (!isDurableCodexDenyLane(kernelDecision, providerId, context)) return undefined;
    const occurrence = getRepeatApprovalState(sessionId, interaction.promptId, {
      windowMs,
      decisions: ['escalated', 'denied'],
    }).countWindow + 1;
    const rule = kernelDecision.label || context.toolName;

    const provider = getProvider(interaction.providerId);
    let optIdx = -1;
    try {
      optIdx = (provider && typeof provider._optionIndexForDurableDeny === 'function')
        ? provider._optionIndexForDurableDeny(interaction)
        : -1;
    } catch { optIdx = -1; /* expected: a provider parse hiccup degrades to the escalate-only (press nothing) safe path below */ }

    if (occurrence === 1) {
      let decisionId;
      try {
        decisionId = await dbModule.addApprovalDecision({
          sessionId,
          toolName: context.toolName,
          commandSummary,
          fullContext: context.fullContext.slice(0, 2000),
          warning: context.warning,
          decision: 'escalated',
          reasoning: kernelDecision.reason || 'Needs review before allowing.',
          decidedBy: kernelDecision.decidedBy,
          riskLevel: kernelDecision.riskLevel,
          commandSignature,
          permissionContextId: interaction.promptId,
          actionHash: interaction.approval.actionDigest,
        });
      } catch (e) { console.error('[approval-agent] DB error:', e.message); }
      broadcastFn(sessionId, session, {
        type: 'approval-decision',
        sessionId,
        decision: 'escalated',
        decidedBy: kernelDecision.decidedBy,
        decisionId,
        label: displayLabel,
        reasoning: kernelDecision.reason || '',
        groupKey,
        riskLevel: kernelDecision.riskLevel,
        command: (context.command || '').slice(0, 500),
        warning: context.warning,
        fingerprint: interaction.promptId,
      });
    } else if (_approvalDenyEscalationHandler) {
      try {
        _approvalDenyEscalationHandler({
          sessionId, session, interaction, context,
          fingerprint: interaction.promptId, count: occurrence, windowMs, rule,
        });
      } catch (e) { console.warn('[approval-agent] deny-escalation handler failed:', e?.message || 'unknown'); }
    }

    if (optIdx < 0) {
      // Adversarial safety: the parsed prompt could not be matched to
      // either a durable-deny or a plain-reject option — do NOT press anything.
      console.log(`[approval-agent] Durable-deny answered session=${sessionId.slice(0, 8)} host="${context.command}" option=none occurrence=${occurrence}`);
      recordAdmission({
        event: 'escalated', providerId: interaction.providerId, interactionKind: interaction.kind,
        reasonCode: 'policy_escalated', promptId: interaction.promptId,
        frameChanged: false, userActive: false, source: 'fast_path', outcome: 'escalated', latencyMs: 0,
      });
      return true;
    }

    const optionLabel = interaction.approval.options[optIdx]?.scope === 'deny-future' ? 'd' : 'reject';
    // Occurrence 1 already recorded ONE 'escalated' row above for
    // this exact attempt — recording a SECOND ('denied') row for the same
    // attempt would double-count it in the decisions:['escalated','denied']
    // counter. Every attempt gets exactly one counted row: 'escalated' on
    // occurrence 1, 'denied'/'user-deny-durable' on occurrence >= 2.
    if (occurrence >= 2) {
      try {
        await dbModule.addApprovalDecision({
          sessionId,
          toolName: context.toolName,
          commandSummary: displayLabel,
          fullContext: context.fullContext.slice(0, 2000),
          warning: context.warning,
          decision: 'denied',
          reasoning: kernelDecision.reason || 'Permission Manager deny rule matched.',
          decidedBy: 'user-deny-durable',
          riskLevel: kernelDecision.riskLevel,
          commandSignature,
          permissionContextId: interaction.promptId,
          actionHash: interaction.approval.actionDigest,
        });
      } catch (e) { console.error('[approval-agent] DB error:', e.message); }
    }

    // The breaker (not the deleted per-session latch) gates
    // repeated durable-deny attempts on this exact prompt; human input is
    // never routed through this lane, so no bypass check is needed here.
    // PEEK only — the single spend point lives inside the scheduler's
    // sampleEvidence (lib/pty-approval-scheduler.js), immediately before the
    // mirror is consulted. This is a classification-time check, well before
    // `scheduleRescueAttempt` below, so an `allow()` here would burn a token
    // on every occurrence even when the attempt never reaches delivery.
    const breakerGate = breaker.peek(sessionId, interaction.promptId);
    if (!breakerGate.ok) {
      console.log(`[approval-agent] Durable-deny withheld session=${sessionId.slice(0, 8)} host="${context.command}" reason=breaker_open occurrence=${occurrence}`);
      recordAdmission({
        event: 'escalated', providerId: interaction.providerId, interactionKind: interaction.kind,
        reasonCode: 'breaker_open', promptId: interaction.promptId,
        frameChanged: false, userActive: false, source: 'fast_path', outcome: 'escalated', latencyMs: 0,
      });
      return true;
    }

    // The write lease is issued INSIDE the scheduler now, after the
    // broker episode opens — this lane just passes the option index it
    // already resolved.
    const execution = await scheduleRescueAttempt(sessionId, session, context, headlessWorker, broadcastFn, {
      type: 'approval-decision',
      sessionId,
      decision: 'denied',
      decidedBy: 'user-deny-durable',
      label: displayLabel,
      reasoning: kernelDecision.reason || '',
      riskLevel: kernelDecision.riskLevel,
    }, {
      interaction,
      optionIndex: optIdx,
      snapshotProvider: options.snapshotProvider,
      verifySnapshotProvider: options.verifySnapshotProvider,
      verifyDelayMs: options.verifyDelayMs,
      scheduleTimeoutMs: options.scheduleTimeoutMs,
      source: 'fast_path',
    });

    console.log(`[approval-agent] Durable-deny answered session=${sessionId.slice(0, 8)} host="${context.command}" option=${optionLabel} occurrence=${occurrence}`);
    recordAdmission({
      event: execution.sent ? 'executed' : 'escalated',
      providerId: interaction.providerId, interactionKind: interaction.kind,
      reasonCode: 'policy_denied', promptId: interaction.promptId,
      frameChanged: false, userActive: false, source: 'fast_path',
      outcome: execution.verified === true ? 'denied' : (execution.status || 'unresolved'), latencyMs: 0,
    });
    // Breaker succeed/open is handled inside schedulePtyApproval itself
    // (it receives `breaker` as a dependency) — no separate latch bookkeeping
    // here.
    return execution.verified === true || execution.sent === true;
  }

  return { handleDurableDenyLane };
}

module.exports = { createDurableDenyLane, setApprovalDenyEscalationHandler, isDurableCodexDenyLane };
