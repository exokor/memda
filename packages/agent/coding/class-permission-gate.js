'use strict';

// The class-driven permission gate. A tool whose registry class is `network`
// (web_fetch, web_search, check_url, mail_attachments, ...) or `write` (move_file,
// remember_fact, calendar_create, create_job, notification, reminder_create, ...) reaches
// permissionService.authorize once per call, even when it is absent from the legacy name
// list and has no tool-specific request branch. The default verdict is unchanged: with no
// rules the local evaluator allows, and an owner's CTM deny/ask rule is enforced.

const { inferSideEffect } = require('./tool-side-effect');

const CHECKED_CLASSES = new Set(['network', 'write']);

function classGated(tool) {
  return CHECKED_CLASSES.has(inferSideEffect(tool));
}

// The generic request for a class-checked tool with no specific branch. Without it
// authorize() would short-circuit an empty request list to "No permission required" (the
// vacuous-check bug recorded for open_url). `classGate` scopes the outage fallback
// below to these requests, so the per-tool branches keep their own behaviour.
function classGateRequests(tool, { base, root, sessionId, mode }) {
  const sideEffect = inferSideEffect(tool);
  if (!CHECKED_CLASSES.has(sideEffect)) return null;
  return [{
    ...base,
    permission: tool,
    pattern: '*',
    classGate: true,
    sideEffect,
    metadata: { ...base.metadata, classGate: true, sideEffect },
    check: { tool, command: '', args: [], projectPath: root, sessionId, mode, classGate: true, sideEffect },
  }];
}

// CTM unreachable or slow (bridge error or its 25 s budget) on a class-gated request from an
// unattended surface (headless, a job, a delegated worker, a non-`ctm` channel): nobody can
// answer the degraded ask, so it would become a deny and silently strip web research from
// every unattended path. Keep the LOCAL verdict instead, and only when it is `allow`: a local
// ask or deny still resolves as a deny, so the fallback never upgrades. Interactive surfaces
// keep the degraded approval card unchanged. Mutates and returns `evaluated`.
function applyUnattendedLocalFallback(evaluated, request, unattended) {
  const localDecision = evaluated.localVerdict?.decision || '';
  delete evaluated.localVerdict;
  if (request?.classGate !== true || !unattended || !evaluated.degraded
    || evaluated.class !== 'degraded_ask' || localDecision !== 'allow') return evaluated;
  return Object.assign(evaluated, {
    decision: 'allow',
    class: 'allow',
    source: 'degraded-local',
    reason: `CTM permission bridge unavailable; local policy allows ${request.tool}`,
    trace: [...(evaluated.trace || []), {
      gate: 'degraded-local-fallback',
      outcome: 'allow',
      source: 'memda-local',
      reason: 'Unattended surface: kept the local verdict for a class-gated request while the CTM bridge was unavailable',
    }],
  });
}

module.exports = {
  CHECKED_CLASSES,
  classGated,
  classGateRequests,
  applyUnattendedLocalFallback,
};
