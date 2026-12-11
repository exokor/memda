'use strict';

const approvalHook = require('./approval-hook');
const laneDenials = require('./program/lane-denials');

// CTM's OWN PreToolUse deny for a program lane is a denial too — recorded with
// kind `ctm_hook`, and the deny this route already decided is left BYTE-FOR-BYTE unchanged. A
// non-lane session records nothing (recordDenial's own no-op); a failed record never changes the answer.
function recordCtmHookDenial({ session, payload, decision, denialDeps }) {
  return laneDenials.recordDenial({
    session,
    toolName: payload.tool_name,
    toolInput: payload.tool_input,
    toolUseId: payload.tool_use_id,
    reason: String(decision.reason || ''),
    source: 'ctm_hook',
    verdict: decision,
  }, denialDeps || {});
}

async function resolveClaudeApprovalHookResponse(options = {}) {
  const {
    context = {}, decision = {}, session = null, payload = {},
    permissionRequestReview = false, park, questionPark, denialDeps = {},
  } = options;
  // Claude Code's
  // `PermissionDenied` event fires on EVERY auto-mode denial — including one with no classifier verdict,
  // which draws no dialog — and its payload carries the exact tool_input and the classifier's `reason`.
  // Handled FIRST: no unmapped short-circuit, no permission-mode deferral and no park is consulted (the
  // refusal already happened upstream), and the answer is `{}` — no decision, no retry — so the hook
  // never blocks a turn. For a program lane this mints ONE `lane.denial` event to the lane's EM
  // (lib/program/lane-denials.js); every other session records nothing.
  if (context.hookEventName === 'PermissionDenied') {
    await laneDenials.recordDenial({
      session,
      toolName: payload.tool_name,
      toolInput: payload.tool_input,
      toolUseId: payload.tool_use_id,
      reason: String(payload.reason || ''),
      source: 'auto_mode',
      verdict: decision,
    }, denialDeps);
    return { route: 'pass', responseBody: {}, parked: false, reasonCode: 'permission_denied_recorded' };
  }
  // The structured
  // AskUserQuestion channel. It is handled FIRST — before the unmapped short-circuit, because
  // AskUserQuestion is deliberately unmapped — and ONLY for a PermissionRequest event: a
  // PreToolUse AskUserQuestion keeps the unmapped `{}` pass-through below (PreToolUse hides
  // the desk dialog while a hook waits, PermissionRequest does not). The approval cascade is never
  // run and the approval park is never touched.
  if (context.hookEventName === 'PermissionRequest' && payload.tool_name === 'AskUserQuestion') {
    const parsed = approvalHook.questionContextFromHookPayload(payload);
    // No usable question payload, or no live channel for this session (a program TL, a headless
    // worker — approvalPark false — or a session CTM cannot name): fall through to Claude's own
    // native dialog.
    if (parsed && session?.id && typeof questionPark === 'function') {
      const resolution = await questionPark(parsed.questions);
      if (resolution && typeof resolution === 'object' && resolution.answers) {
        return {
          route: 'allow',
          responseBody: approvalHook.questionAnswerOutput(parsed.questions, resolution.answers),
          parked: true,
        };
      }
      // 'pass' (the terminal answered first) or 'ask' (the deadline elapsed): an empty body.
      // The desk dialog was never blocked, so Claude simply ignores a late reply.
      return { route: 'pass', responseBody: {}, parked: true };
    }
    return { route: 'pass', responseBody: {}, parked: false };
  }
  // THE EM'S OWN ANSWER, read
  // first. Before any decision is returned, a program-lane PreToolUse asks whether its EM allowed THIS
  // exact call (`lib/program/lane-denials.js#consumeAllowance` — one-shot, exact session + tool + input,
  // 30-minute TTL). Only PreToolUse: a PermissionRequest is a dialog answered in the moment, and the
  // PermissionDenied path above is a refusal that already happened. NEVER over a hard-floor deny — a
  // `permissionRequestReview` call skips this check and returns the floor's own deny below — and never for
  // a session CTM cannot name (a consumed allowance with no session to re-run it in is not an answer).
  if (context.hookEventName === 'PreToolUse' && !permissionRequestReview && session?.id) {
    const allowed = laneDenials.consumeAllowance({
      sessionId: session.id,
      toolName: payload.tool_name,
      toolInput: payload.tool_input,
    });
    if (allowed) {
      return {
        route: 'allow',
        responseBody: approvalHook.hookResponseBody({
          _route: 'allow',
          permissionDecision: 'allow',
          permissionDecisionReason: `Your EM allowed this exact call once (lane denial ${allowed.denialId})`,
        }),
        parked: false,
        reasonCode: 'lane_denial_allowance',
      };
    }
  }
  // An unmapped Claude tool (approvalHook.contextFromHookPayload could not
  // classify tool_name) never reaches decideApproval — `decision` may be whatever the
  // caller happened to pass (or nothing at all); this branch ignores it entirely and
  // returns the same "no decision" body Claude treats as "fall through to your own
  // native prompt", for both PreToolUse and PermissionRequest event shapes.
  if (context.unmapped) {
    return { route: 'pass', responseBody: {}, parked: false };
  }
  const permissionRequest = context.hookEventName === 'PermissionRequest';
  if (permissionRequest) {
    let output = approvalHook.mapDecisionToPermissionRequestOutput(decision, {
      permissionSuggestions: context.permissionSuggestions,
    });
    let parked = false;
    if (output._route === 'ask' && session?.id && typeof park === 'function') {
      parked = true;
      const label = String(context.command || payload.tool_name || 'approval')
        .replace(/\s+/g, ' ').slice(0, 120).trim();
      const finalRoute = await park(label);
      const reason = finalRoute === 'ask'
        ? (decision.reason || 'Handed to your native prompt (unanswered)')
        : (finalRoute === 'allow' ? 'You approved this command' : 'You denied this command');
      output = finalRoute === 'allow'
        ? approvalHook.mapDecisionToPermissionRequestOutput({ decision: 'allow', reason })
        : finalRoute === 'deny'
          ? approvalHook.mapDecisionToPermissionRequestOutput({ decision: 'deny', reason })
          : { _route: 'ask' };
    }
    return {
      route: output._route,
      responseBody: approvalHook.permissionRequestHookResponseBody(output),
      parked,
    };
  }

  if (permissionRequestReview) {
    const responseBody = approvalHook.mapDecisionToPreToolFloorOutput(decision);
    // This is CTM's hard-floor PreToolUse deny — a denial for the lane's EM too (kind ctm_hook).
    if (responseBody.hookSpecificOutput) await recordCtmHookDenial({ session, payload, decision, denialDeps });
    return { route: responseBody.hookSpecificOutput ? 'deny' : 'pass', responseBody, parked: false };
  }

  let output = approvalHook.mapDecisionToHookOutput(decision);
  let parked = false;
  // Before parking a non-objective 'ask' for a human,
  // honour the session's own permission_mode. Objective refusals (blocklist/user-deny/
  // permission-rules/policy, or the protected_path_write heuristic) are NEVER deferred
  // or bypass-allowed here — isObjectiveEscalation guards that in the SAME predicate the
  // tests use, so this list can never drift out of sync with escalationRouteForMode's own
  // defensive check.
  if (output._route === 'ask' && !approvalHook.isObjectiveEscalation(decision)) {
    const modeRoute = approvalHook.escalationRouteForMode(context.permissionMode, decision);
    if (modeRoute === 'pass') {
      // Empty hook body == "no decision" -> Claude's own native permission flow (rules,
      // mode, classifier) decides. NEVER the literal permissionDecision 'defer' (that halts
      // the turn with stop_reason:'tool_deferred' and the tool never runs).
      return { route: 'pass', responseBody: {}, parked: false, reasonCode: 'deferred_to_native_mode' };
    }
    if (modeRoute === 'allow') {
      return {
        route: 'allow',
        responseBody: approvalHook.hookResponseBody({
          _route: 'allow',
          permissionDecision: 'allow',
          permissionDecisionReason: 'bypassPermissions mode — CTM defers to the session mode',
        }),
        parked: false,
        reasonCode: 'bypass_mode_allow',
      };
    }
  }
  if (output._route === 'ask' && session?.id && typeof park === 'function') {
    parked = true;
    const label = String(context.command || payload.tool_name || 'approval')
      .replace(/\s+/g, ' ').slice(0, 120).trim();
    const finalRoute = await park(label);
    const reason = finalRoute === 'ask'
      ? (decision.reason || 'Handed to your native prompt (unanswered)')
      : (finalRoute === 'allow' ? 'You approved this command' : 'You denied this command');
    output = { _route: finalRoute, permissionDecision: finalRoute, permissionDecisionReason: reason };
  }
  // CTM's own PreToolUse deny for a program lane mints ONE `lane.denial` event
  // (kind `ctm_hook`) — the deny itself is returned byte-for-byte as it was decided.
  // `parked` excludes the human answer — a park that came back 'deny' is the EM/owner
  // DECIDING this call, not a refusal that already happened, so re-recording it would mint a
  // `lane.denial` asking the EM to answer the deny it just gave. Only CTM's OWN unparked deny records.
  if (output._route === 'deny' && !parked) await recordCtmHookDenial({ session, payload, decision, denialDeps });
  return { route: output._route, responseBody: approvalHook.hookResponseBody(output), parked };
}

module.exports = { resolveClaudeApprovalHookResponse };
