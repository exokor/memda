'use strict';

const { execFile } = require('../process-launch');
const path = require('node:path');
const { promisify } = require('node:util');
const { registerApiRoutes, ROUTE_DECLINED } = require('../api-router');
const { sessionPolicy } = require('../session-class');
// The session-type read asks the shared family predicate instead of spelling the
// brand literal itself. The value written elsewhere (`type: 'memda'`) is unchanged.
const { familyEquals } = require('@memda/shared/brand-family');
const leadWorkPolicy = require('../lead-work-policy');
// The repeat suffix needs
// to know whether the refused session is a program lane — read from the ONE marker its launch set.
const { isProgramLaneSpawn: isProgramLaneSession } = require('../lead-session-policy');
const leadWorkTracker = require('../lead-work-tracker');
const { boolFlag } = require('../env-flags');
const pushGuard = require('../program/push-guard');
// The LIVE-DB WRITE GUARD: a read-write `sqlite3` on the live CTM/Memda data directory is refused at
// the Bash PreToolUse path, pointing at a read-only reopen — a read-write connection checkpoints and
// unlinks the WAL/SHM sidecars on close, and a read-only one cannot. The predicate is pure
// (lib/live-db-write-guard.js); this file owns only the wiring and the data-dir read, exactly as it
// does for the push guard above.
const liveDbWriteGuard = require('../live-db-write-guard');
const { getDataDir } = require('../data-dir');
// The dialog->owner-question conversion passes an `ask`. The dialog's own question IS the ask
// when it validates (a single line ending in "?"); otherwise the buttons carry the answer and the ask is
// the fixed "Which option?". validateAsk is the store's ONE validator, so the two doors cannot drift.
const { validateAsk } = require('../program/owner-questions');
// The TL-decision-rights switch. Read through the one
// module that owns it (lib/program/tl-decisions-flag.js) so "off" cannot mean two things here and in
// lib/program/report.js / stage.js / watchdog.js.
const { tlDecisionsEnabled, emAskGuardEnabled } = require('../program/tl-decisions-flag');
// The forward, for a claim-backed lane's grant read and consume. lib/program/*
// requires no lib/api module, so this edge adds no cycle.
const tlForward = require('../program/tl-forward');
// The PROGRAMS flag (lib/api/programs.js FLAG_NAME = CTM_SUPER_AGENT, default ON) — the
// same gate that goes on every program route and that lib/program/watchdog-wiring.js#startProgramWatchdog
// puts on the engine. Asked through this one function, never a second copy of the flag name, so "with
// programs off nothing changes" cannot drift. The module body owns no side effects (its routes register
// in server/init/14.js#register), so loading it here does not reorder any route table.
const programsApi = require('./programs');
// A grant-covered push asks
// nobody. Default ON (boolFlag(name, true)); '0' restores today's behaviour (the guard's allow is
// discarded and the whole command runs the normal cascade).
const GRANT_COVERS_PUSH_FLAG = 'CTM_PROGRAM_GRANT_COVERS_PUSH';
// The live-db write guard's own switch (lib/env-flags.js `CTM_LIVE_DB_WRITE_GUARD`, default ON).
// `0` restores today's behaviour exactly: no command is refused by this guard.
const LIVE_DB_WRITE_GUARD_FLAG = liveDbWriteGuard.FLAG_NAME;

let _deps = null;
const _unmappedApprovalHookToolsLogged = new Set();

function configure(deps = {}) {
  _deps = deps;
  // The tracker's DB fallback ("this prompt launched a worker") reads
  // worker_sessions through the same dbModule the rest of this route already uses.
  leadWorkTracker.configure({ dbModule: deps.dbModule });
}

function collectBody(req, onEnd) {
  const chunks = [];
  req.on('data', (chunk) => { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')); });
  req.on('end', () => onEnd(Buffer.concat(chunks).toString('utf8')));
}

async function handleDoctor(req, res) {
  if (typeof _deps.isLocalOrVerifiedOwner === 'function' && !_deps.isLocalOrVerifiedOwner(req)) {
    _deps.sendJsonResponse(res, 403, { ok: false, error: 'localhost_or_owner_required' });
    return;
  }
  try {
    const doctor = await _deps.buildPermissionBridgeDoctor();
    _deps.sendJsonResponse(res, doctor.ok ? 200 : 503, doctor);
  } catch (error) {
    _deps.sendJsonResponse(res, 503, {
      ok: false,
      error: error.message || 'permission_bridge_doctor_failed',
    });
  }
}

async function handleDynamicResolution(req, res, url) {
  const canonical = /^\/api\/sessions\/([^/]+)\/permissions\/([^/]+)\/resolutions$/.exec(url.pathname);
  const legacy = /^\/api\/permissions\/memda\/([^/]+)\/resolve$/.exec(url.pathname);
  const match = canonical || legacy;
  if (!match || req.method !== 'POST') return ROUTE_DECLINED;
  try {
    const body = await _deps.readJsonRequestBody(req, { limitBytes: 32 * 1024 });
    const sessionId = canonical
      ? decodeURIComponent(canonical[1])
      : String(body.sessionId || body.ctmViewSessionId || '');
    const requestId = decodeURIComponent(match[canonical ? 2 : 1]);
    const session = _deps.getSession(sessionId);
    if (!session || !familyEquals(session.type, 'memda')) {
      _deps.sendJsonResponse(res, 404, {
        ok: false, status: 404, state: 'stale', code: 'permission_session_not_found',
      });
      return undefined;
    }
    const ownerDecision = await _deps.sessionOwnerDecisionAsync(sessionId);
    if (_deps.ownerDecisionInvalidRequest(ownerDecision)) {
      _deps.sendJsonResponse(res, 409, {
        ok: false, status: 409, state: 'stale', code: 'permission_session_invalid',
      });
      return undefined;
    }
    if (!ownerDecision.ok) _deps.emitOwnerMismatchDiagnostic(ownerDecision);
    const receipt = await _deps.permissionResolutionCoordinator.resolve({
      ...body,
      requestId,
      sessionId,
      action: body.action || body.decision || '',
    });
    if (receipt.status === 200) {
      await _deps.resolveMemdaApprovalLifecycle({
        db: _deps.dbModule,
        runtimeApprovals: _deps.runtimeApprovals,
        permId: requestId,
        sessionId,
        decision: receipt.action,
      });
    }
    _deps.broadcastMemdaPermissionReceipt(receipt);
    _deps.sendJsonResponse(res, receipt.status, receipt);
  } catch (error) {
    const invalid = error?.code === 'permission_request_invalid' || error instanceof SyntaxError;
    _deps.sendJsonResponse(res, invalid ? 400 : 503, {
      ok: false,
      status: invalid ? 400 : 503,
      state: invalid ? 'stale' : 'forwarding',
      code: invalid ? 'permission_request_invalid' : 'permission_resolution_unavailable',
      retryable: !invalid,
      error: error.message || String(error),
    });
  }
  return undefined;
}

function handleCheck(req, res) {
  collectBody(req, async (body) => {
    try {
      const data = JSON.parse(body);
      const envelope = data.envelope && typeof data.envelope === 'object' ? data.envelope : {};
      const tool = data.tool || envelope.tool || '';
      const command = data.command || envelope.command || '';
      const args = data.args || {};
      const projectPath = data.project_path || envelope.projectRoot || envelope.cwd || '';
      const sessionId = data.session_id || envelope.sessionId || '';
      const searchText = `${tool} ${command} ${JSON.stringify(args)}`;
      let explicitPolicy = null;
      const permissionRules = _deps.controlSnapshot.getPermissionRules();
      for (const rule of permissionRules) {
        if (rule.tool_name && rule.tool_name !== tool && rule.tool_name !== '*') continue;
        if (rule.project_path && rule.project_path !== '*' && projectPath
          && !projectPath.startsWith(rule.project_path)) continue;
        try {
          if (rule.pattern && rule.pattern !== '*') {
            const matcher = new RegExp(rule.pattern, 'i');
            if (!matcher.test(command || '') && !matcher.test(searchText)) continue;
          }
          explicitPolicy = {
            action: rule.action || 'ask',
            ruleId: rule.id,
            rule: `${rule.tool_name} / ${rule.pattern}`,
            decidedBy: 'permission-rules',
            reason: `Matched permission rule: ${rule.tool_name} / ${rule.pattern}`,
          };
          break;
        } catch (error) {
          _deps.logError('[approval] permission rule error:', error.message);
        }
      }
      const toolNames = {
        run_shell: 'Bash', write_file: 'Write', edit_file: 'Edit',
        multi_edit: 'Edit', apply_patch: 'Edit', read_file: 'Read',
        write_outside_root: 'Write', mcp_call: 'MCP', skill: 'Skill',
      };
      const mcp = envelope.mcp || {};
      const context = {
        toolName: toolNames[tool] || tool || 'Bash',
        command: command || '', warning: '', fullContext: command || '', provider: 'memda',
        cwd: envelope.cwd || projectPath, projectRoot: envelope.projectRoot || projectPath,
        files: envelope.files || [], networkTargets: envelope.networkTargets || [],
        mcpServer: mcp.server || '', mcpTool: mcp.tool || '', toolInput: args,
        sessionId, turnId: envelope.turnId || '', callId: envelope.callId || '',
        approvalId: envelope.approvalId || '',
      };
      const session = { title: data.goal || '', goal: data.goal || '', goalSource: 'memda_prompt', cwd: projectPath || '' };
      if (data.schema_version === 2 && data.action_plan) {
        const planDecision = await _deps.evaluateMemdaActionPlan({
          plan: data.action_plan,
          rules: permissionRules,
          projectPath,
          sessionId,
          turnId: envelope.turnId || '',
          artifactCapabilities: Array.isArray(data.artifact_capabilities) ? data.artifact_capabilities : [],
          decideAction: async (action, actionPolicy) => _deps.approvalAgent.decideApproval({
            ...context,
            command: _deps.actionCommand(action),
            fullContext: _deps.actionCommand(action),
            files: action.fileTargets || [],
          }, session, {
            provider: 'memda', sessionId, turnId: envelope.turnId || '',
            callId: envelope.callId || '', approvalId: envelope.approvalId || '',
            explicitPolicy: actionPolicy,
          }),
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(_deps.applyMemdaPlanRollout({
          ...planDecision,
          source: `ctm-auto-approver:${planDecision.decided_by}`,
          actionHash: planDecision.actionHash || envelope.actionHash || '',
        })));
        return;
      }
      const decision = await _deps.approvalAgent.decideApproval(context, session, {
        provider: 'memda', sessionId, turnId: envelope.turnId || '',
        callId: envelope.callId || '', approvalId: envelope.approvalId || '',
        explicitPolicy, envelope,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        decision: decision.decision,
        source: `ctm-auto-approver:${decision.decidedBy}`,
        reason: decision.reason || '', risk_level: decision.riskLevel || '',
        decided_by: decision.decidedBy || '', actionHash: decision.actionHash || '',
        trace: decision.trace || [], degraded: decision.degraded || false,
        scope: decision.scope || 'once', rule_id: decision.ruleId || null,
      }));
    } catch (error) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: error.message }));
    }
  });
}

function handleRegister(req, res) {
  collectBody(req, async (body) => {
    try {
      const data = JSON.parse(body || '{}');
      const requestId = String(data.request_id || data.requestId || '').slice(0, 120);
      if (!requestId) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: 'request_id required' }));
        return;
      }
      const command = String(data.command || '').slice(0, 2000);
      const memdaSessionId = String(data.memda_session_id || data.session_id || data.sessionId || '');
      const ctmSessionId = String(data.ctm_session_id || data.session_id || data.sessionId || '');
      const rowId = await _deps.dbModule.addApprovalDecision({
        sessionId: ctmSessionId, toolName: String(data.tool || ''),
        commandSummary: (command || String(data.pattern || 'approval')).slice(0, 160),
        fullContext: command, warning: '', decision: 'escalated',
        reasoning: String(data.reason || 'Memda coding approval').slice(0, 500),
        decidedBy: 'memda', riskLevel: String(data.risk_level || data.riskLevel || 'medium'),
        commandSignature: String(data.pattern || ''), memdaRequestId: requestId, memdaSessionId,
        permissionSchemaVersion: Number(data.schema_version) >= 2 ? 2 : 1,
        permissionContextId: String(data.permission_context_id || ''), turnId: String(data.turn_id || ''),
        providerTurnId: String(data.provider_turn_id || data.turn_id || ''),
        runtimeTurnId: String(data.runtime_turn_id || ''), toolCallId: String(data.tool_call_id || ''),
        actionHash: String(data.action_hash || ''), planHash: String(data.plan_hash || ''),
        intentHash: String(data.intent_hash || ''), intentRevision: Number(data.intent_revision) || 0,
        approvalOptions: Array.isArray(data.approval_options) ? data.approval_options : [],
        reasonCode: String(data.reason_code || ''), stateRevision: Math.max(1, Number(data.state_revision) || 1),
      });
      try {
        _deps.runtimeApprovals.recordRuntimeApprovalRequested(_deps.dbModule, {
          approvalId: `memda:${requestId}`, ctmSessionId,
          turnId: String(data.runtime_turn_id || data.turn_id || ''), adapter: 'memda',
          source: 'memda-register', requestId, toolName: String(data.tool || ''),
          prompt: command || String(data.pattern || 'approval'),
          riskLevel: String(data.risk_level || data.riskLevel || 'medium'),
          requestedAtMs: _deps.now(), actionHash: String(data.action_hash || data.actionHash || ''),
          trace: Array.isArray(data.trace) ? data.trace : [], degraded: Boolean(data.degraded),
          scope: String(data.scope || 'once'),
          metadata: {
            schemaVersion: Number(data.schema_version) >= 2 ? 2 : 1,
            approvalDecisionRowId: rowId, runtimeTurnId: String(data.runtime_turn_id || ''),
            pattern: String(data.pattern || ''), decisionId: String(data.decision_id || ''),
            planHash: String(data.plan_hash || ''), parserRevision: String(data.parser_revision || ''),
            approvalOptions: Array.isArray(data.approval_options) ? data.approval_options : [],
            expiresAtMs: Number.isFinite(Number(data.expires_at_ms)) ? Number(data.expires_at_ms) : null,
          },
        });
      } catch (error) {
        _deps.logError('[runtime-approval] Memda register record failed:', error.message);
      }
      _deps.broadcastDataChanged('approval-escalations', 'POST');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, rowId }));
    } catch (error) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: error.message }));
    }
  });
}

// ---------------------------------------------------------------------------
// A NATIVE sub-agent is not the lead.
// ---------------------------------------------------------------------------
// A Claude Code sub-agent (the Agent/Task tool) runs inside the parent process, so its tool calls
// arrive at this SAME PreToolUse approval hook carrying the LEAD's session_id and resolve to the
// lead's session. Claude Code marks each such call with the agent's own identity, and this repo
// already carries the proof of the fields it sends:
//   * `agent_id` — hoisted verbatim for the status hook ("agent_id: rawField(hook.agent_id)",
//     bin/claude-hook.js:217), and present (next to `agent_type`) on a sub-agent lifecycle hook
//     payload, e.g. `{ "agent_id": "<16-hex agent id>", "agent_type": "general-purpose",
//     "hook_event_name": "SubagentStart" }`;
//   * `agent_type` — read by this feature's own payload context: "Claude Code sends agent_type only
//     for sub-agent tool calls; main-thread calls yield ''" (lib/approval-hook.js:342-344).
// `parent_session_id` / `child_session_id` are the two other child-turn identifiers the repo already
// treats as "not the root" (lib/agent-memory-hook-client.js:19; lib/telemetry-receiver.js:382
// answers `{ matched: false, reason: 'child_turn' }` for exactly these). ANY non-empty one means the
// call belongs to a sub-agent, never to the lead.
//
// Why it matters: the lead-work rule (lib/lead-work-policy.js) budgets the LEAD — the session
// that has a delegate to hand to. A native sub-agent IS that delegate (the fallback whenever a
// routed worker is down), so its call is judged as `sessionRole: 'worker'` and is never refused by
// the long-command or self-edit-budget rule. Everything else in the cascade is unchanged — a
// sub-agent's call still runs the normal approval rules.
function isSubagentHookPayload(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  for (const field of ['agent_id', 'agent_type', 'parent_session_id', 'child_session_id']) {
    if (String(p[field] == null ? '' : p[field]).trim()) return true;
  }
  return false;
}

// Claude Code's `PermissionDenied` event fires on EVERY auto-mode denial — the refusal ALREADY
// happened upstream, so there is nothing here to decide. It is handled FIRST, beside the PostToolUse
// release above, so a refusal that already happened never runs `programGuardVerdict` or `decideApproval`
// (which would re-judge an action Claude has already refused, and a verdict is not needed to record it)
// and is never parked. The resolver's own PermissionDenied branch mints the ONE `lane.denial` event for
// a program lane and answers `{}` — no decision, no retry — so the hook can never block the turn. A
// record that fails is REPORTED by lib/program/lane-denials.js (it never rejects) and must never change
// that `{}` answer, so this call is guarded too.
async function answerPermissionDenied({ payload, session, res }) {
  try {
    await _deps.resolveClaudeApprovalHookResponse({
      context: _deps.approvalHook.contextFromHookPayload(payload),
      // No verdict: this path never ran decideApproval, so the denial's `tier` is recorded as null
      // (lib/program/lane-denials.js) — recomputed from the full verdict when the EM answers.
      // The store the lane lookup reads is S.dbModule; the EM event router is bound at boot by
      // lib/program/watchdog-wiring.js#installDenialRouter.
      decision: {},
      session,
      payload,
      denialDeps: { db: _deps.dbModule },
    });
  } catch (error) {
    // REPORT: the refusal already happened — a failed record must never turn the answer into an error
    _deps.logWarn(`[approval-hook] PermissionDenied record failed: ${(error && error.message) || error}`);
  }
  if (!res.writableEnded) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  }
}

function handleApprovalHook(req, res) {
  collectBody(req, async (body) => {
    const startedAt = _deps.now();
    try {
      const payload = JSON.parse(body || '{}');
      const claudeSessionId = payload.session_id || '';
      const cwd = payload.cwd || '';
      const session = _deps.findLiveSessionByAnyId(claudeSessionId) || { title: '', cwd };
      if (session && session._approvalHookToken
        && !_deps.approvalHook.hookTokenOk(session._approvalHookToken, req.headers?.authorization)) {
        _deps.logWarn(`[approval-hook] token mismatch for session=${String(claudeSessionId).slice(0, 8)} — rejecting (fail-closed → native prompt)`);
        if (!res.writableEnded) {
          res.statusCode = 403;
          res.end(JSON.stringify({ error: 'hook token mismatch' }));
        }
        return;
      }
      if (session?.id && cwd) {
        try { _deps.observeSessionCwd(session.id, session, cwd, 'approval-hook'); }
        catch (error) { void error; }
      }
      if (session?.id) _deps.markServerSessionHookActivity(session, _deps.now());
      // The SELF-CONTAINED
      // terminal-first release: THIS CTM (the one holding the park) sees the ask's own return even when
      // the machine's global hooks point at another port. A PostToolUse(-Failure) is NOT a decision
      // event — the ask already resolved — so release the main agent's park and answer `{}` at once.
      const hookEventName = String(payload.hook_event_name || '');
      if (hookEventName === 'PostToolUse' || hookEventName === 'PostToolUseFailure') {
        if (session?.id && !isSubagentHookPayload(payload)
          && _deps.approvalHook.isQuestionReleaseEvent(payload)) {
          const released = _deps.approvalHook.resolveQuestionPark(session.id, 'pass');
          if (released) {
            _deps.logInfo(`[approval-hook] ${hookEventName} AskUserQuestion released a live question park (terminal-first) session=${String(session.id).slice(0, 8)}`);
          }
        }
        if (!res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{}');
        }
        return;
      }
      // A `PermissionDenied` refusal already happened upstream — record it and answer `{}`.
      if (hookEventName === 'PermissionDenied') return answerPermissionDenied({ payload, session, res });
      // (terminal-first, BACKSTOP only): a new MAIN-AGENT event on this endpoint for a
      // session with a LIVE question park means the desk already answered — while a PermissionRequest
      // hook is pending Claude keeps the turn open, so this can only arrive after the terminal's own
      // answer let the turn continue (the terminal answer wins and the pending hook process
      // returns a late, ignored reply). The primary release is the AskUserQuestion call's own
      // PostToolUse / PostToolUseFailure, plus Stop / UserPromptSubmit, on the INGRESS route
      // (lib/approval-hook.js#releaseQuestionParkForHookPayload, called from
      // lib/api/ingress.js#handleClaudeHook) — PostToolUse IS received by CTM, on
      // /hook/claude/…, just never on this approval endpoint. That primary signal is what covers the
      // turn-ending-in-plain-text case this seam alone would leave parked for the whole deadline.
      // A SUB-AGENT's PreToolUse shares the session id (isSubagentHookPayload), so it must NOT
      // release the main agent's pending question.
      if (session?.id && !isSubagentHookPayload(payload)) _deps.approvalHook.resolveQuestionPark(session.id, 'pass');
      const context = _deps.approvalHook.contextFromHookPayload(payload);
      // The program guard runs BEFORE the normal
      // decision. Its predicates are false for every other tool: a Bash/WebFetch push or raw
      // session-input call, a program member's `SendMessage`, a program TL's
      // `AskUserQuestion`, and — in every session — an agent call to the owner-only grant
      // routes. A denial here is final: it never reaches decideApproval and never parks.
      const programGuard = await programGuardVerdict(payload, session, cwd);
      // A refusal from the program guard or the live-db write guard is final (guardDenyDecision).
      const guardDecision = guardDenyDecision(programGuard, payload, session, cwd);
      const shortCircuit = !!guardDecision;
      let decision;
      if (guardDecision) {
        decision = guardDecision;
      } else if (programGuard && programGuard.allow && boolFlag(GRANT_COVERS_PUSH_FLAG, true)) {
        decision = await decideCoveredPush(programGuard.allow, context, session);
      } else if (context.unmapped) {
        if (!_unmappedApprovalHookToolsLogged.has(payload.tool_name)) {
          _unmappedApprovalHookToolsLogged.add(payload.tool_name);
          _deps.logWarn(`[approval-hook] unmapped tool_name=${JSON.stringify(payload.tool_name)}; pass-through to native prompt (reasonCode=${_deps.approvalHook.UNMAPPED_TOOL_REASON_CODE})`);
        }
        decision = {
          decision: 'ask',
          decidedBy: 'unmapped_tool',
          reasonCode: _deps.approvalHook.UNMAPPED_TOOL_REASON_CODE,
          reason: 'Unmapped tool; not evaluated',
        };
      } else {
        // The lead-work rule runs BEFORE the approval cascade and
        // short-circuits it — a denied long command / over-budget self-edit is decidedBy
        // 'policy', which mapDecisionToHookOutput turns into a hard permissionDecision:deny,
        // so it is never parked for a human. Workers are never denied (sessionRole !== 'lead').
        // A NATIVE sub-agent (Agent tool) shares the lead's session_id but is not the lead —
        // isSubagentHookPayload() reads the agent identity off the payload, and a sub-agent call is
        // judged as a worker so the lead's long-command / self-edit budget never refuses the very
        // hand-off it asks for.
        const lead = leadWorkPolicy.decideLeadWork({
          toolName: payload.tool_name,
          command: payload.tool_input?.command,
          filePath: payload.tool_input?.file_path || payload.tool_input?.notebook_path,
          cwd,
          sessionRole: isSubagentHookPayload(payload) ? 'worker'
            : (session?.id ? (session.agentRole === 'worker' ? 'worker' : 'lead') : 'unknown'),
          // A program-lane repeat refusal ends with the `memda_program_report` suffix.
          isProgramLane: session?.id ? isProgramLaneSession(session.id) : false,
          ...leadWorkTracker.snapshot(session?.id),
        });
        if (lead.deny) {
          // Record the refusal so the NEXT denial for this target in this prompt
          // escalates (the input above already spreads the snapshot's `deniesThisPrompt`). One
          // denial per tool call; a session this seam cannot name is never counted.
          if (session?.id) leadWorkTracker.noteDeny(session.id, lead.denyKey);
          decision = {
            decision: 'deny',
            decidedBy: 'policy',
            reasonCode: lead.reasonCode,
            reason: lead.reason,
            riskLevel: 'medium',
          };
        } else {
          decision = await _deps.approvalAgent.decideApproval(context, session);
        }
      }
      const {
        route, responseBody, parked, reasonCode: resolvedReasonCode,
      } = await _deps.resolveClaudeApprovalHookResponse({
        // A program-guard refusal must reach the agent even for a tool the hook does
        // not map — `SendMessage` is exactly that, and the resolver's unmapped short-circuit answers a
        // `{}` pass-through (Claude's native prompt decides) whatever `decision` says, silently
        // dropping the denial. The guard's deny IS the decision this call owes the agent, so it is
        // asked as one. The live-db write guard's refusal is asked the same way. Every other call
        // keeps the unmapped pass-through untouched.
        context: shortCircuit ? { ...context, unmapped: false } : context,
        decision,
        session,
        payload,
        permissionRequestReview: _deps.approvalHook.permissionRequestEnabled(_deps.env),
        // worker-session-class: a headless worker has no human to park for (approvalPark false) — the ask is returned unparked.
        park: sessionPolicy(session).approvalPark ? (label) => _deps.parkHookApproval(session, context, decision, label) : undefined,
        // The structured question channel's park. Supplied ONLY when the call is not already refused
        // by a guard (a program lead's AskUserQuestion returns `{}` and is never parked, and neither
        // is a command the live-db write guard refused) and the session may park at all (a headless
        // worker has no human). The park/answer mechanics live in lib/approval-hook.js (reachable
        // through the same `_deps.approvalHook` the module already exposes), so no additional
        // injected dep is needed.
        questionPark: (!shortCircuit && sessionPolicy(session).approvalPark && (session?.id || claudeSessionId))
          ? (questions) => _deps.approvalHook.parkQuestion(session.id || claudeSessionId, questions)
          : undefined,
      });
      // The resolver's own reasonCode (deferred_to_native_mode / bypass_mode_allow)
      // takes priority when present — decision.reasonCode reflects decideApproval's verdict,
      // not the mode-honouring short-circuit the resolver applied on top of it.
      const effectiveReasonCode = resolvedReasonCode || decision.reasonCode || '';
      const durationMs = _deps.now() - startedAt;
      _deps.recordSessionDiagnostic(session.id || claudeSessionId, 'approval-hook', {
        tool: payload.tool_name, command: String(context.command || '').slice(0, 200),
        route, hookEventName: context.hookEventName,
        decidedBy: decision.decidedBy, riskLevel: decision.riskLevel,
        permissionMode: context.permissionMode, durationMs, reasonCode: effectiveReasonCode,
      });
      _deps.logInfo(`[approval-hook] ${context.hookEventName} ${payload.tool_name} -> ${route} (decidedBy=${decision.decidedBy} risk=${decision.riskLevel || '-'} mode=${context.permissionMode || '-'} durationMs=${durationMs} reasonCode=${effectiveReasonCode || '-'}${decision.protectedRule ? ` rule=${decision.protectedRule} path=${JSON.stringify(decision.protectedPath || '')}` : ''} session=${String(claudeSessionId).slice(0, 8)})`);
      if (!parked && (route === 'deny' || route === 'ask')) {
        try {
          await _deps.dbModule.addApprovalDecision({
            sessionId: session.id || claudeSessionId, toolName: context.toolName,
            // Written CLOSED — a non-parked deny/ask is answered inside Claude, nothing
            // ever resolves an 'escalated' row, so it would ghost in the Pending tab forever.
            decision: route === 'deny' ? 'denied' : 'dismissed', decidedBy: decision.decidedBy || 'hook',
            riskLevel: decision.riskLevel || 'medium', reasonCode: effectiveReasonCode,
            resultReason: String(decision.reason || '').slice(0, 300),
          });
        } catch (error) {
          _deps.logError('[approval-hook] ledger write failed:', error.message);
        }
      } else if (!parked && route === 'pass' && effectiveReasonCode === 'deferred_to_native_mode') {
        // A deferred-to-native-mode PreToolUse never parks and never runs
        // decideApproval to a terminal allow/deny — it must still leave ONE closed ledger
        // row (decision:'dismissed') so the Pending tab never shows a ghost row for it.
        try {
          await _deps.dbModule.addApprovalDecision({
            sessionId: session.id || claudeSessionId, toolName: context.toolName,
            decision: 'dismissed', decidedBy: decision.decidedBy || 'hook',
            riskLevel: decision.riskLevel || 'medium', reasonCode: effectiveReasonCode,
            resultReason: String(decision.reason || '').slice(0, 300),
          });
        } catch (error) {
          _deps.logError('[approval-hook] ledger write failed:', error.message);
        }
      }
      if (!res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(responseBody));
      }
    } catch (error) {
      _deps.logError('[approval-hook] error:', error.message);
      if (!res.writableEnded) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: error.message }));
      }
    }
  });
}

// --- The program push guard at the PreToolUse menu route -----
//
// Every Claude tool call in a CTM-spawned session reaches handleApprovalHook. It asks the guard
// (lib/program/push-guard.js — pure; this file owns only the wiring and the git reads) BEFORE the
// normal cascade, and turns a denial into an explicit decision:'deny', which mapDecisionToHookOutput
// renders as a hard permissionDecision:'deny' (and isObjectiveEscalation keeps out of every
// permission_mode deferral/park path).
//
// (Flag CTM_PROGRAM_GRANT_COVERS_PUSH, default ON): a COVERED PUSH asks nobody. When
// the guard reports {allow} and the command is a plain push (push-guard.commandWithoutPushes), the
// push clauses are silently allowed as decidedBy:'program-owner-grant' and any REMAINDER is judged
// by the normal cascade alone (withCommand). A non-plain push clause (an env prefix, a git global
// other than -C, a program-naming flag) makes commandWithoutPushes null, so the WHOLE command runs
// today's cascade and a deny rule still decides it. A pass changes nothing.

// The git reads are bounded AND async. This hook runs on CTM's single event loop: a
// `*Sync` git read would freeze every other session's I/O for up to the timeout, so each read is an
// async child process with a 3 s budget (Claude's hook timeout is the outer bound).
const GIT_READ_TIMEOUT_MS = 3000;
const GIT_READ_MAX_BUFFER = 1 << 20;
const execFileAsync = promisify(execFile);

// A READ THAT FAILED IS NOT A READ THAT ANSWERED "no such revision". The guard must not confuse the
// two: git's own clean miss (`rev-parse --verify --quiet` exits 1 with NO output) is an answer — the
// name is not in this repository — and is reported at once as `push_target_unresolved`, while a read
// that never ran to completion is this process's problem, not the lane's. That second set is
// load-shaped, not lane-shaped: the 3 s budget killing the child, a child dying on a signal, a spawn
// refused under pressure (EAGAIN/EMFILE/ENFILE), or the spawn broker dying mid-flight
// (lib/process-launch.js → CTM_SPAWN_BROKER_EXITED, "never retried silently").
// A lane's push can be refused `push_target_unresolved` while `git rev-parse` prints the same
// sha in the same directory; one retry is what separates a hiccup
// from a verdict, and it cannot turn a genuinely missing revision into a resolution (that shape is
// never retried — its exit status is a number, not a failing spawn).
const GIT_READ_ATTEMPTS = 2;
const TRANSIENT_GIT_READ_CODES = Object.freeze(new Set([
  'EAGAIN', 'EMFILE', 'ENFILE', 'ENOMEM', 'EBUSY', 'EPIPE', 'ERR_IPC_CHANNEL_CLOSED',
  'CTM_SPAWN_BROKER_EXITED',
]));

/** True for a read that was interrupted rather than answered — see GIT_READ_ATTEMPTS above. A plain
 *  non-zero exit (`code: 1`, no signal) is git ANSWERING, and is never retried. */
function isTransientGitReadFailure(error) {
  if (!error || typeof error !== 'object') return false;
  if (error.killed === true) return true; // our own 3 s budget killed the child
  if (String(error.signal || '')) return true; // died on a signal (SIGTERM/SIGKILL) — never an answer
  return TRANSIENT_GIT_READ_CODES.has(String(error.code || ''));
}

/** One async git read in the session cwd, stdout or a rejected promise (a non-zero exit, a timeout,
 *  or a missing binary). `execFile`'s 3 s timeout kills the child and rejects with `killed: true`.
 *  A transient failure is retried ONCE (GIT_READ_ATTEMPTS): the retry re-forks, and a broker that
 *  died mid-flight is replaced by the next call (lib/process-launch.js).
 *
 *  SHAPE-TOLERANT ON PURPOSE. lib/hermetic-agent-child-process-preload.js re-wraps
 *  `child_process.execFile` for the test suite and its wrapper keeps the callback but DROPS
 *  `util.promisify.custom`, so under the hermetic runner `promisify(execFile)` resolves with the
 *  bare stdout STRING and `{ stdout }` destructuring is undefined — which would make every read
 *  come back empty and have the guard fail-closed on `push_target_unresolved` for a push that is in
 *  fact fine. The same normalization, same reason, lib/program/batch-integrate.js#runProcess already
 *  pins (lib/harness-model-profile.js and lib/background-stop.js solve it with the callback form
 *  instead); correct in both environments. */
async function runGit(cwd, args) {
  // NEVER `process.cwd()`. A resolved directory that is empty means there is no repository
  // this push can be read in — the server's own cwd is every session's directory at once and this
  // session's repository by no stretch, so an empty cwd is a REFUSAL (the caller turns the throw into
  // `push_target_unresolved`), never a read in CTM's install directory.
  if (!cwd) throw new Error('push-guard: no directory to resolve a push in');
  for (let attempt = 1; ; attempt += 1) {
    try {
      const result = await execFileAsync('git', args, {
        cwd,
        encoding: 'utf8',
        timeout: GIT_READ_TIMEOUT_MS,
        maxBuffer: GIT_READ_MAX_BUFFER,
      });
      const stdout = result && typeof result === 'object' ? result.stdout : result;
      return String(stdout || '');
    } catch (error) {
      if (attempt >= GIT_READ_ATTEMPTS || !isTransientGitReadFailure(error)) throw error;
      // REPORT: a retried read is worth one line — it is the only trace that the guard's verdict came
      // from a second attempt, which is exactly what the refusal could not show.
      if (_deps && typeof _deps.logWarn === 'function') {
        _deps.logWarn(`[push-guard] git ${String(args[0] || '')} read failed transiently (${error.code || error.signal || 'unknown'}); retrying once`);
      }
    }
  }
}

/** The directory ONE push resolves in — the caller's base cwd, moved by the push's own
 *  `cd`/`-C` (already composed by `parseGitPush`). An empty base, or an empty result, THROWS: there is
 *  no repository to read, and falling back to CTM's own cwd would answer a question nobody asked. */
function dirOf(base, push) {
  const b = String(base || '');
  if (!b) throw new Error('push-guard: no session directory to resolve a push in');
  return push && push.dir ? path.resolve(b, push.dir) : b;
}

/** The guard's injected `resolve`: git reads in the push's OWN directory. Every rejection is the
 *  guard's fail-closed `push_target_unresolved`, so an unreadable repository never reads as a matching
 *  one. `dirOf` moves the read into the directory the push runs in and reads the PUSH
 *  url (`get-url --push`) — what git actually pushes to, which may differ from the fetch url. */
function gitResolver(cwd) {
  return {
    async remoteUrl(remote, push) {
      const raw = String(remote || '');
      // A URL or a filesystem path IS the remote — git only looks names like `origin` up.
      if (raw.includes('/') || raw.includes(':')) return raw;
      return (await runGit(dirOf(cwd, push), ['remote', 'get-url', '--push', raw])).trim();
    },
    async revParse(src, push) {
      return (await runGit(dirOf(cwd, push), ['rev-parse', '--verify', '--quiet', `${src}^{commit}`])).trim();
    },
    // git's own default for a bare `git push`: the current branch, as a full ref.
    async defaultPushRef(push) {
      const branch = (await runGit(dirOf(cwd, push), ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
      return branch && branch !== 'HEAD' ? `refs/heads/${branch}` : '';
    },
  };
}

// `programLane`, `readPushGrants`, `consumePushUse` and the READY-target read moved
// to lib/program/push-grant-inputs.js, so the landing publication guard (a lib/program module) and this
// push guard share ONE copy. These three thin wrappers bind that module to THIS route's configured
// dbModule, so every call site below is byte-identical to what it read before the move.
const pushGrantInputs = require('../program/push-grant-inputs');

/** The session's program membership, shaped for the guard — or null (a non-program session, or no
 *  program tables at all), which is what leaves every other session's hook decision unchanged.
 *  `home` is set ONLY when the context came from an active `program_member_claims` row
 *  — i.e. the lane's program lives on ANOTHER machine (`lib/program/membership.js#claimContextFor`).
 *  A local membership row leaves it `''`, which is what keeps every local lane on today's path. */
function programLane(sessionId) {
  return pushGrantInputs.programLane(sessionId, { dbModule: _deps && _deps.dbModule });
}

/** The peer transport the forwarded grant read/consume travels on. `deps.peerDeps` is
 *  the ONE injection seam the sibling forward already uses (lib/api/programs.js#configure →
 *  lib/program/tl-forward.js#createForwardDeps: "a caller that hands one in replaces the whole bundle
 *  rather than one reader at a time"); with none, this reads the production bundle
 *  (lib/program/peer-handlers.js#productionPeerDeps), required LAZILY so this route module boots
 *  nothing and adds no load-order edge. */
function programPeerDeps() {
  const injected = (_deps || {}).peerDeps;
  if (injected && typeof injected === 'object') return injected;
  return require('../program/peer-handlers').productionPeerDeps();
}

/**
 * The push-guard inputs for a CLAIM-BACKED lane, read from the machine that
 * holds the program through the forward. Both halves matter: the GRANT rows (the whole point)
 * and the lane's READY push targets, without which no standing grant could ever be spent from
 * here (push-guard requires the lane's READY report for the exact sha, and that row is the
 * home's too — the home writes the report over there). `{ok:false}` on any failure: fail closed.
 * @returns {Promise<{ok:true, grants:Array, readyTargets:Array, consume:Function}|{ok:false, code:string}>}
 */
async function remotePushGuardInputs(lane) {
  const claim = { homeInstanceId: lane.home };
  const read = await tlForward.readRemoteGrants({
    claim, callerSessionId: lane.sessionId, programId: lane.programId, deps: programPeerDeps(),
  });
  if (read.ok !== true) return { ok: false, code: String(read.code || 'grants_unavailable') };
  return {
    ok: true,
    grants: read.grants,
    readyTargets: read.readyTargets,
    consume: (grant, use) => tlForward.consumeRemoteGrant({
      claim, callerSessionId: lane.sessionId, grantId: grant && grant.id, use, deps: programPeerDeps(),
    }),
  };
}

/** The grantee's own `git_push` rows, PLUS the caller's program's ACTIVE program-wide standing rows —
 *  the shared reader (lib/program/push-grant-inputs.js), bound to this route's dbModule. */
function readPushGrants(sessionId, programId) {
  return pushGrantInputs.readPushGrants(sessionId, programId, { dbModule: _deps && _deps.dbModule });
}

/** Spend exactly one use of a standing grant for this lane, recording the sha + READY report id. */
function consumePushUse(grant, lane, use) {
  return pushGrantInputs.consumePushUse(grant, lane, use, { dbModule: _deps && _deps.dbModule });
}

/** `mismatch` is push-guard's `{field, granted, asked}` payload — passed straight into
 *  the one render point, so the agent's `permissionDecisionReason` names the field that diverged.
 *  `text` — when supplied — is the whole refusal, verbatim (the converted EM dialog's text
 *  names a question id `denyMessage` has no other way to know). With no `text` the bytes are unchanged. */
function guardDeny(reasonCode, mismatch, text) {
  return { reasonCode, reason: text === undefined ? pushGuard.denyMessage(reasonCode, mismatch) : String(text) };
}

/**
 * A shallow copy of `context` whose command is the non-push remainder. `contextFromHookPayload`
 * (lib/approval-hook.js) populates `command` (the text `decideApproval`'s cascade — matchPermission /
 * the blocklist / the per-clause retry — reads) and `fullContext` (its fallback), so both are rewritten;
 * `toolInput.command` rides along when the caller supplied one. The original context is never mutated.
 */
function withCommand(context, rest) {
  const base = context && typeof context === 'object' ? context : {};
  const next = { ...base, command: rest, fullContext: rest };
  if (base.toolInput && typeof base.toolInput === 'object') {
    next.toolInput = { ...base.toolInput, command: rest };
  }
  return next;
}

/**
 * The decision for a push the guard's owner grant covers — the hook callback's
 * covered-push branch, kept out of that callback so its own-line budget stays put.
 *
 * Allow just the push clauses; the REST of the command is judged by the normal cascade, alone.
 * remainder `''` (only coverable pushes) → allow at once; remainder `null` (cannot be split safely,
 * incl. any heredoc or a non-plain push clause) → today's whole-command cascade; a non-empty
 * remainder's own ask/deny stands exactly as today (`; rm -rf x` parks).
 * @param {{grantIds:string[]}} allow the guard's verdict (grant ids that cover this push)
 */
async function decideCoveredPush(allow, context, session) {
  const covered = {
    decision: 'allow',
    decidedBy: 'program-owner-grant',
    reasonCode: 'owner_grant',
    riskLevel: 'low',
    reason: `Owner grant ${allow.grantIds.join(', ')} covers this push.`,
  };
  const rest = pushGuard.commandWithoutPushes(String(context.command || ''));
  if (rest === '') return covered;
  if (rest === null) return _deps.approvalAgent.decideApproval(context, session);
  const restDecision = await _deps.approvalAgent.decideApproval(withCommand(context, rest), session);
  return restDecision.decision === 'allow' ? covered : restDecision;
}

/**
 * The verdict for one PreToolUse payload, or null when the call is none of the guard's business
 * (the normal decision path then runs, unchanged). The owner-only-route refusal is FLAG-INDEPENDENT
 * — it is defence in depth over the grant surface, not part of it. The `SendMessage` and the
 * `AskUserQuestion` refusals are gated on their OWN flags (CTM_SUPER_AGENT / CTM_PROGRAM_TL_DECISIONS).
 *
 * Every refusal is `{deny}`; a `git push` the guard ALLOWS from an active grant is
 * `{allow:{grantIds, standing}}`, which the caller turns into a covered push instead of
 * discarding it. Only `decidePush`'s `allow` produces `{allow}`; every other call is `null`.
 * @returns {Promise<null | {deny:{reasonCode:string, reason:string}}
 *   | {allow:{grantIds:string[], standing:boolean}}>}
 */
async function programGuardVerdict(payload, session, cwd) {
  const toolInput = payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {};
  if (pushGuard.isAgentGrantDecisionCall(payload.tool_name, toolInput)) {
    return { deny: guardDeny(pushGuard.REASON.OWNER_ONLY_ROUTE) };
  }
  // A program MEMBER's `SendMessage` is raw cross-session chat and is refused — the
  // line is program state (program_report / lane_message / ruling / grant request). Gated on
  // CTM_SUPER_AGENT alone, NOT on the grants flag: talking through program state is the program
  // surface, not a grant feature. The cheapest test (a tool-name compare) runs first, so no call
  // without a `SendMessage` pays for the membership read, and a NON-member falls through to the
  // ordinary path below utterly unchanged ("Outside programs, nothing changes").
  if (pushGuard.isCrossSessionMessageCall(payload.tool_name, toolInput) && programsApi.superAgentEnabled()) {
    if (programLane((session && session.id) || payload.session_id || '')) {
      return { deny: guardDeny(pushGuard.REASON.CROSS_SESSION_CHAT) };
    }
  }
  // The `AskUserQuestion` refusal, in the SAME response shape as the
  // SendMessage refusal above. A program TL is refused first with the lane text (a lane asks its EM,
  // never the owner). A program EM is refused next with the em_ask_owner text: the blocking dialog holds
  // its session, so CTM cannot deliver lane reports until it closes — the EM re-asks through
  // memda_owner_question_open. A non-member (or a non-program session) falls through to the unchanged
  // path below, where the unmapped pass-through ({}) hands the question to Claude's own widget.
  // TL branch gated on CTM_PROGRAM_TL_DECISIONS; EM branch on CTM_PROGRAM_EM_ASK_GUARD.
  // Both default ON; '0' on either restores the pre-change pass-through for that role.
  if (pushGuard.isOwnerQuestionCall(payload.tool_name)) {
    const member = programLane((session && session.id) || payload.session_id || '');
    if (member && String(member.role || '') === 'tl' && tlDecisionsEnabled()) {
      return { deny: guardDeny(pushGuard.REASON.TL_ASK_OWNER) };
    }
    if (member && String(member.role || '') === 'em' && emAskGuardEnabled()) {
      // The EM's dialog is converted — CTM opens the owner question itself, from the
      // dialog's own question and options, and the refusal names the question id the answer arrives on. The
      // EM's session is the asker and its program the program; the store is the ONE owner-question instance
      // (lib/api/programs.js#ownerQuestions, built in lib/api/programs/parts/03-register.js), which already
      // fires the owner-ask dirty hook, so the ask reaches the phone the way every other question does.
      // A store that is missing, refuses or throws falls back to today's EM_ASK_OWNER refusal (the EM
      // re-asks through memda_owner_question_open) — never a held dialog, never an allow.
      if (pushGuard.emAskConvertEnabled()) {
        const askerSessionId = String((session && session.id) || payload.session_id || '');
        const parsed = _deps.approvalHook.questionContextFromHookPayload(payload);
        const asked = parsed ? pushGuard.ownerQuestionFromAskUser(parsed.questions) : null;
        const store = asked ? programsApi.ownerQuestions : null;
        let opened = null;
        if (store) {
          try {
            // The dialog question is the ask when it qualifies; else "Which option?". An EM dialog
            // always carries options, so the buttons carry the answer either way.
            const askCheck = validateAsk(asked.question);
            opened = await store.open({
              askerSessionId, programId: member.programId,
              question: asked.question, ask: askCheck.ok ? askCheck.ask : 'Which option?',
              howToAnswer: pushGuard.OPTION_HOW_TO_ANSWER, options: asked.options,
            });
          } catch (error) {
            // REPORT: one line, then today's refusal. A failed open must never become a held dialog (the
            // REPORT: one line, then today's refusal. A failed open must never become a held dialog,
            // and must never read as "the owner was asked".
            _deps.logError('[program-guard] em ask convert failed:', (error && (error.code || error.message)) || error);
            opened = null;
          }
        }
        if (opened && opened.ok) {
          return { deny: guardDeny(pushGuard.REASON.EM_ASK_CONVERTED, undefined, pushGuard.emAskConvertedText(opened.question.id)) };
        }
      }
      return { deny: guardDeny(pushGuard.REASON.EM_ASK_OWNER) };
    }
  }
  // With the grants flag off, pushes are today's behaviour (pass) — only the deny above
  // survives, exactly as specified.
  if (!boolFlag(pushGuard.GRANTS_FLAG_NAME, true)) return null;
  const lane = programLane((session && session.id) || payload.session_id || '');
  if (!lane) return null;
  if (pushGuard.isSessionInputCall(payload.tool_name, toolInput)) {
    return { deny: guardDeny(pushGuard.REASON.SESSION_INPUT) };
  }
  if (String(lane.role || '') !== 'tl') return null; // only a lane TL holds a push grant
  const parsed = pushGuard.parseGitPush(String(toolInput.command == null ? '' : toolInput.command));
  // The lane's OWN READY push targets, so a standing grant can require this
  // exact sha (the same dbModule handle every read above uses — no second handle is opened).
  // A CLAIM-BACKED lane has neither these rows nor the grants here — both live on the
  // machine that holds the program, so the guard reads them through the forward instead, lazily (only
  // a real push pays for the peer call) and fail-closed.
  const inputs = lane.home
    ? { loadInputs: () => remotePushGuardInputs(lane) }
    : pushGrantInputs.localPushGuardInputs(lane, { dbModule: _deps && _deps.dbModule });
  const verdict = await pushGuard.decidePush({
    parsed,
    lane,
    ...inputs,
    // A `command` that runs on ANOTHER machine (a non-Bash tool — today only
    // `mcp__memda__hub_exec`) is resolved from its LITERAL text alone. Its remote NAME would mean
    // something only in that machine's repository, which this process cannot read, so a name, a path or
    // a missing remote is `remote_push_needs_literal_target` — never a local git read. A local push
    // (`Bash`) reads git in the session's own directory: the hook payload's `cwd` (the directory the
    // Bash call runs in), or — when a payload carries none — the directory the session was launched in.
    // NEVER the CTM server's own process.cwd(): that is every session's directory at once and this
    // session's repository by no stretch, and a read there answers a question nobody asked (
    // which cwd the restarted primary handed this hook is exactly what the refusal could not say).
    resolve: String(payload.tool_name || '') === 'Bash'
      ? gitResolver(cwd || (session && session.cwd) || '')
      : pushGuard.literalResolver(),
  });
  // A deny that named a mismatched field passes it through; every other reason is
  // rendered exactly as before (the payload is undefined for those).
  if (verdict.decision === 'deny') return { deny: guardDeny(verdict.reason, verdict.mismatch) };
  // The guard ANSWERED ALLOW from an active grant. The verdict is carried out (not
  // discarded) so the caller can allow just the push clauses and judge the rest alone.
  if (verdict.decision === 'allow') {
    // `grant_ids` names EXACT grants only; a standing-grant push spends its uses here, so the covering
    // id rides in `standing_uses` — include both (deduplicated) so the reason names what really covered
    // the push instead of an empty list.
    const ids = [
      ...(Array.isArray(verdict.grant_ids) ? verdict.grant_ids : []),
      ...(Array.isArray(verdict.standing_uses) ? verdict.standing_uses.map((use) => use && use.grant_id) : []),
    ].map((id) => String(id)).filter(Boolean);
    return {
      allow: {
        grantIds: [...new Set(ids)],
        standing: verdict.standing === true,
      },
    };
  }
  return null;
}

/**
 * The deny decision owed when a guard refuses this call, or null. The program guard's refusal wins;
 * the live-db write guard (a read-write `sqlite3` on the live data directory, refused in EVERY
 * session as defence in depth) runs only when the program guard did not refuse. Either refusal is
 * final: it never reaches decideApproval, is kept out of the unmapped pass-through (which would
 * answer `{}` and silently drop it) and out of the question park.
 */
function guardDenyDecision(programGuard, payload, session, cwd) {
  const guardDenial = programGuard && programGuard.deny ? programGuard.deny : null;
  const denial = guardDenial || liveDbWriteGuardDenial(payload, session, cwd);
  if (!denial) return null;
  return {
    decision: 'deny',
    decidedBy: guardDenial ? 'program-push-guard' : 'live-db-write-guard',
    reasonCode: denial.reasonCode,
    reason: denial.reason,
    riskLevel: 'medium',
  };
}

/**
 * The live-db write guard's verdict for one PreToolUse payload, or null when this call is not its
 * business (only a Bash command can be, and only while CTM_LIVE_DB_WRITE_GUARD is not `0`). The
 * command is judged in the directory it runs in — the hook payload's `cwd`, or the directory the
 * session was launched in — against `getDataDir()` (lib/data-dir.js), the SAME resolver the rest of
 * CTM uses, so a dev instance's scratch dir is never mistaken for the live one.
 *
 * @returns {null | {deny:true, reason:string, hint:string, target:string, reasonCode:string}}
 */
function liveDbWriteGuardDenial(payload, session, cwd) {
  if (String(payload.tool_name || '') !== 'Bash') return null;
  if (!boolFlag(LIVE_DB_WRITE_GUARD_FLAG, true)) return null;
  const toolInput = payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {};
  const command = toolInput.command;
  if (typeof command !== 'string' || !command.trim()) return null;
  const verdict = liveDbWriteGuard.liveDbWriteVerdict({
    command,
    cwd: cwd || (session && session.cwd) || '',
    liveDataDirs: [getDataDir()],
  });
  return verdict && verdict.deny ? verdict : null;
}

function handleRecord(req, res) {
  collectBody(req, async (body) => {
    try {
      const data = JSON.parse(body);
      const { tool, command, args, decision, session_id: sessionId } = data;
      const requestId = String(data.request_id || data.requestId || '').slice(0, 120);
      const terminal = ['allow', 'approved', 'deny', 'timeout', 'expired'].includes(String(decision || ''));
      if (requestId && terminal) {
        await _deps.resolveMemdaApprovalLifecycle({
          db: _deps.dbModule, runtimeApprovals: _deps.runtimeApprovals,
          permId: requestId, sessionId: sessionId || '',
          decision: decision === 'approved' ? 'allow' : decision,
        });
      }
      if (decision === 'allow' || decision === 'approved') {
        _deps.approvalSelfAdapt.learnFromApproveAfterEscalation({
          sessionId: sessionId || '', dbModule: _deps.dbModule,
        });
      }
      await _deps.dbModule.addPermissionLog({
        session_id: sessionId || '', tool_name: tool || '', action_taken: decision || '',
        details: JSON.stringify({
          request_id: requestId, class: String(data.class || ''),
          reason: String(data.reason || '').slice(0, 300), matched_rule: data.matched_rule || null,
          source: String(data.source || ''), command: String(command || '').slice(0, 300),
          args: Array.isArray(args) ? args.slice(0, 20) : [],
        }).slice(0, 2000),
      });
      res.end(JSON.stringify({ ok: true }));
    } catch (error) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: error.message }));
    }
  });
}

function handleWarnings(req, res, url) {
  void req;
  const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit')) || 50));
  const status = url.searchParams.get('status') || 'open';
  const sessionId = url.searchParams.get('sessionId') || '';
  _deps.sendJsonResponse(res, 200, {
    ok: true,
    warnings: _deps.dbModule.listApprovalAiRefinementWarnings({ limit, status, sessionId }),
  });
}

function handleRules(req, res, url) {
  void req;
  const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit')) || 50));
  const status = url.searchParams.get('status') || '';
  const providerId = url.searchParams.get('providerId') || '';
  _deps.sendJsonResponse(res, 200, {
    ok: true,
    rules: _deps.dbModule.listApprovalAiRefinementRules({ limit, status, providerId }),
  });
}

// The box-local
// DECLINE door. The owner's card Dismiss posts `{row}` here (or the hub forwards its `decline` decision
// through `/api/owner-asks/decide`); either way the write lands in THIS Mac's permission ledger via
// `S.permissionsService.decline(row)`. The wall's loopback-only admin row is the gate (init/03.js), so no
// in-handler credential check is needed — same shape as the sibling permission routes in
// server/parts/50-api-capabilities.js.
async function handleDecline(req, res) {
  let body = null;
  try {
    body = await _deps.readJsonRequestBody(req, { limitBytes: 8 * 1024 });
  } catch {
    return _deps.sendJsonResponse(res, 400, { ok: false, error: 'invalid_body' });
  }
  const data = body && typeof body === 'object' ? body : {};
  const row = String((data.row != null ? data.row : data.rowId) || '').trim().slice(0, 120);
  if (!row) return _deps.sendJsonResponse(res, 400, { ok: false, error: 'row_required' });
  const service = typeof _deps.permissionsService === 'function' ? _deps.permissionsService() : _deps.permissionsService;
  if (!service || typeof service.decline !== 'function') {
    return _deps.sendJsonResponse(res, 503, { ok: false, error: 'owner_asks_unavailable' });
  }
  try {
    const result = await service.decline(row);
    if (!result || result.ok !== true) {
      return _deps.sendJsonResponse(res, 400, { ok: false, error: (result && result.error) || 'decline_failed' });
    }
    return _deps.sendJsonResponse(res, 200, { ok: true, state: 'declined', rowId: result.rowId || row, needKinds: result.needKinds || [] });
  } catch {
    return _deps.sendJsonResponse(res, 502, { ok: false, error: 'decline_failed' });
  }
}

function register() {
  registerApiRoutes('permissions', [
    { method: 'GET', path: '/api/permissions/doctor', handler: handleDoctor },
    { method: 'POST', path: '/api/permissions/check', handler: handleCheck },
    { method: 'POST', path: '/api/permissions/decline', handler: handleDecline },
    { method: 'POST', path: '/api/permissions/memda-check', handler: handleCheck },
    { method: 'POST', path: '/api/permissions/memda-register', handler: handleRegister },
    { method: 'POST', path: '/api/approval/hook', handler: handleApprovalHook },
    { method: 'POST', path: '/api/permissions/memda-record', handler: handleRecord },
    { method: 'GET', path: '/api/approval-ai-refinement/warnings', handler: handleWarnings },
    { method: 'GET', path: '/api/approval-ai-refinement/rules', handler: handleRules },
    { method: '*', prefix: '/api/', handler: handleDynamicResolution },
  ]);
}

module.exports = {
  configure,
  handleDoctor,
  handleDynamicResolution,
  handleCheck,
  handleDecline,
  handleRegister,
  handleApprovalHook,
  handleRecord,
  handleWarnings,
  handleRules,
  register,
};
