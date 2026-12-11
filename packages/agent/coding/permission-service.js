'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const {
  checkPermission,
  recordPermissionEvent,
  registerEscalation,
  isCtmPermissionBridgeConfigured,
} = require('../tools/permission-checker');
const { analyzeShellCommand, initParser: initShellParser, bashArityPrefix } = require('../tools/shell-analyzer');
const shellSandbox = require('./shell-sandbox');
const { isPersistBanned } = require('../tools/shell-policy');
const {
  structuredShellDenial,
  structuredDestructiveAsk,
  structuredForbidden,
  structuredWrapperAsk,
  structuredRuleDeny,
  structuredGrantGate,
} = require('../tools/shell-denial');
const { createMemdaActionEnvelope } = require('./permission-action');
const { classGateRequests, applyUnattendedLocalFallback } = require('./class-permission-gate');
const { defaultRunArtifactRegistry } = require('./run-artifact-registry');
const errorSink = require('../lib/error-sink');
const {
  comparePermissionIntentExpected,
  createPermissionIntent,
  normalizePermissionReply,
} = require('@memda/shared/permission-intent');

// Shell builtins that only navigate; skipped when choosing the approval card's
// display pattern so a leading `cd` doesn't label the request as "cd *".
const _DISPLAY_NAV = new Set(['cd', 'pushd', 'popd', 'dirs']);

// Pick the pattern shown on the approval card (and stored for "always" rules)
// for a compound run_shell command: the first meaningful (non-navigation)
// clause, so `cd /x && git push` is labelled `git push *`, not `cd *`.
function pickShellDisplayPattern(clauses, command) {
  const meaningful = clauses.find((t) => Array.isArray(t) && t.length > 0 && !_DISPLAY_NAV.has(t[0]))
    || (clauses.length > 0 ? clauses[0] : null);
  if (meaningful && meaningful.length > 0) {
    return `${bashArityPrefix(meaningful).join(' ')} *`;
  }
  return `${String(command).split(/\s+/)[0] || '*'} *`;
}
const { PermissionRulesStore } = require('./permission-rules-store');
const { inferPatchPaths } = require('./patch-paths');

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
const PERSISTABLE_APPROVAL_OPTIONS = Object.freeze([
  'allow_once',
  'allow_always_project',
  'allow_always_user',
  'deny',
]);
const PERMISSION_REASON_TEXT = Object.freeze({
  inline_generated_source: 'This command runs inline source code and needs one-time approval.',
  generated_eval_source: 'This command evaluates generated source code and needs one-time approval.',
  nested_shell_depth: 'This command starts a nested shell whose final actions cannot be verified in advance.',
  xargs_dynamic_input: 'This command builds actions from dynamic input and needs one-time approval.',
  find_dynamic_delete: 'This command may delete dynamically selected files and needs one-time approval.',
  find_dynamic_targets: 'This command acts on dynamically selected files and needs one-time approval.',
});

function permissionReasonProjection(metadata = {}) {
  const evaluated = metadata.evaluated || {};
  const actionPlan = metadata.actionPlan || evaluated.actionPlan || {};
  const opaque = Array.isArray(actionPlan.actions)
    ? actionPlan.actions.find((action) => action && (action.opaqueReason || action.dynamic))
    : null;
  const reasonCode = String(opaque?.opaqueReason || evaluated.reasonCode || evaluated.heuristic?.id || evaluated.class || 'approval_required');
  return {
    reasonCode,
    reasonText: PERMISSION_REASON_TEXT[reasonCode] || String(evaluated.reason || 'Requires approval'),
  };
}
const ASSISTANT_SAFE_ALLOW_TOOLS = new Set([
  'think',
  'search_memories',
  'list_skills',
  'load_skill',
  'read_skill_file',
  'ctm_context',
  'ctm_remote_access_status',
  'ctm_session_search',
  'lookup_person',
  'remember_fact',
  'list_mcp_tools',
  'list_jobs',
  'calendar_events',
  'calendar_list',
  'system_info',
  'clipboard_read',
  'mail_messages',
  'mail_search',
  'read_project_file',
  'search_project',
  'read_file', 'glob', 'grep_files', 'list_directory',
  'start_static_server',
  'stop_static_server', 'github_accounts', 'github_read', 'github_search', // The three read-only GitHub chat twins read the already-connected local account and write nothing
]);
// Timeout semantics for a permission request:
//   > 0                  -> auto-deny after N ms (used for headless/automated runs)
//   === 0                -> headless: resolve immediately via headlessPolicy (no prompt)
//   WAIT_FOR_REPLY (< 0) -> interactive: never auto-deny; stay pending until the user
//                           replies or the session is cleared (matches Claude Code /
//                           opencode, which wait for the user instead of timing out).
// The < 0 case needs no special branch: ask() only arms a timer when the effective
// timeout is > 0, and authorize()'s headless shortcut matches exactly === 0, so a
// negative value naturally falls through to a no-timer wait.
const WAIT_FOR_REPLY = -1;
const _sharedPending = new Map();
const _sharedResolved = new Map();
const RESOLVED_REPLY_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_RESOLVED_REPLIES = 1000;
const permissionReplyStats = Object.create(null);

function recordPermissionReplyOutcome(code) {
  const key = String(code || 'unknown');
  permissionReplyStats[key] = (permissionReplyStats[key] || 0) + 1;
}

function getPermissionReplyStats() {
  return { ...permissionReplyStats };
}

function rememberResolvedReply(requestId, result, resolution = null) {
  const now = Date.now();
  for (const [id, entry] of _sharedResolved) {
    if (entry.expiresAtMs <= now) _sharedResolved.delete(id);
  }
  while (_sharedResolved.size >= MAX_RESOLVED_REPLIES) {
    _sharedResolved.delete(_sharedResolved.keys().next().value);
  }
  _sharedResolved.set(requestId, { result, resolution, expiresAtMs: now + RESOLVED_REPLY_TTL_MS });
}

async function safelyNotifyPermissionObserver(observer, ...args) {
  if (typeof observer !== 'function') return;
  try {
    await observer(...args);
  } catch (error) {
    errorSink.report('permission-service', 'observer-notify', error);
  }
}

class PermissionService {
  constructor({
    events = null,
    rulesStore = null,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    headlessPolicy = 'reject',
    evaluatePermission = checkPermission,
    permissionProfile = '',
    recordPermissionEvent: permissionEventWriter = recordPermissionEvent,
    registerEscalation: escalationRegistrar = registerEscalation,
    registrationRequired = isCtmPermissionBridgeConfigured,
  } = {}) {
    this.events = events;
    this.rulesStore = rulesStore || new PermissionRulesStore();
    this.timeoutMs = timeoutMs;
    this.headlessPolicy = headlessPolicy;
    this.evaluatePermission = evaluatePermission;
    this.permissionProfile = permissionProfile;
    this.recordPermissionEvent = permissionEventWriter;
    this.registerEscalation = escalationRegistrar;
    this.registrationRequired = registrationRequired;
    this.pending = _sharedPending;
    // Additive, observational log of final permission verdicts for this service's
    // lifetime — read out by the orchestrator (runAgentLoop) as `permissionDecisions`
    // so a benchmark run can assert what the permission layer actually decided.
    // Populated from `_recordFinalVerdict`, which already runs on most terminal
    // return paths of `authorize()`.
    this.permissionDecisions = [];
  }

  async authorize({
    sessionId = '',
    tool,
    input = {},
    cwd = '',
    projectRoot = '',
    mode = '',
    goal = '',
    metadata = {},
    timeoutMs,
    headless = false,
    permissionProfile = '',
    onPermissionAsked = null,
    onPermissionRegistering = null,
    onPermissionResolved = null,
    onPermissionDegraded = null,
    deferInteractiveWait = false,
  } = {}) {
    const permissionContextId = metadata.permissionContextId || metadata.permission_context_id || createPermissionContextId();
    const envelope = createMemdaActionEnvelope({
      tool,
      input,
      cwd,
      projectRoot: projectRoot || cwd,
      sessionId,
      turnId: metadata.turnId || metadata.turn_id || '',
      callId: metadata.toolCallId || metadata.callId || metadata.call_id || '',
      approvalId: metadata.approvalId || metadata.approval_id || '',
      env: metadata.env || {},
    });
    const activePermissionProfile = permissionProfile
      || metadata.permissionProfile
      || metadata.permission_profile
      || this.permissionProfile;
    if (activePermissionProfile === 'assistant-safe' && ASSISTANT_SAFE_ALLOW_TOOLS.has(tool)) {
      return {
        decision: 'allow',
        source: 'permission_profile',
        reason: `Allowed by ${activePermissionProfile}`,
        permissionProfile: activePermissionProfile,
        permissionContextId,
        envelope,
        actionHash: envelope.actionHash,
        trace: [],
        degraded: false,
      };
    }
    const requests = await buildToolPermissionRequests(tool, input, {
      cwd,
      projectRoot: projectRoot || cwd,
      sessionId,
      mode,
      goal,
      metadata: { ...metadata, permissionContextId },
    });
    if (requests.length === 0) {
      return {
        decision: 'allow', source: 'default', reason: 'No permission required', permissionContextId,
        permissionProfile: activePermissionProfile,
        envelope, actionHash: envelope.actionHash, trace: [], degraded: false,
      };
    }

    const trace = [];
    let degraded = false;
    let approvedReply = null;

    for (const request of requests) {
      const rawEvaluated = await this.evaluatePermission({
        ...request.check,
        envelope,
        onBridgeSlow: (detail) => safelyNotifyPermissionObserver(onPermissionDegraded, detail, request),
      });
      const evaluated = applyUnattendedLocalFallback({ // Unattended CTM-outage fallback
        ...rawEvaluated,
        class: rawEvaluated.class || (rawEvaluated.decision === 'deny'
          ? 'rule_deny'
          : (rawEvaluated.decision === 'ask' ? 'unlisted_ask' : 'allow')),
        matchedRule: rawEvaluated.matchedRule || null,
      }, request, headless || (timeoutMs ?? this.timeoutMs) === 0);
      this._recordVerdict({
        requestId: '',
        tool: request.tool,
        command: request.metadata?.command || request.pattern,
        args: input.args || [],
        class: evaluated.class || '',
        decision: evaluated.decision,
        reason: evaluated.reason || '',
        matchedRule: evaluated.matchedRule || null,
        sessionId,
        projectPath: projectRoot || cwd,
        source: headless ? 'headless' : 'interactive',
      });
      if (Array.isArray(evaluated.trace)) trace.push(...evaluated.trace);
      degraded = degraded || Boolean(evaluated.degraded);
      if (evaluated.decision === 'allow' && evaluated.actionHash && evaluated.actionHash !== envelope.actionHash) {
        const bindingDenied = {
          decision: 'deny', source: 'binding', class: 'grant_gate', reason: 'Permission decision does not match the requested action',
          ...structuredGrantGate({ command: request.metadata?.command || request.pattern, grantReason: 'grant_mismatch' }),
          request, permissionContextId, envelope, actionHash: envelope.actionHash, trace, degraded,
        };
        this._recordFinalVerdict({ request, evaluated, result: bindingDenied, sessionId, projectPath: projectRoot || cwd });
        return bindingDenied;
      }
      if (evaluated.decision === 'allow') continue;
      // A destructive-ask verdict is not a listed/rules "ask" — it must never be
      // covered by a stored "always" rule (already refuses to persist/return
      // one from findAlways(), this is a belt-and-suspenders guard here so a
      // future rule-store bug can't loosen a destructive command to auto-allow).
      const isDestructiveAsk = evaluated.class === 'destructive_ask';
      const isHeuristicAsk = evaluated.class === 'heuristic_ask';
      const isPersistBan = (request.permission === 'bash' || request.tool === 'run_shell')
        && isPersistBanned(
          request.metadata?.commandClauses || request.metadata?.commandTokens || [],
          request.metadata?.command || request.pattern,
        );
      // An immutable safety-floor deny (sudo/dd/mkfs/... — SHELL_FORBIDDEN_FLOOR):
      // carry the structured, non-approvable denial fields so the controller/UI
      // can distinguish it from an approvable ("ask") destructive command.
      const isFloorDeny = evaluated.class === 'floor';
      if (evaluated.decision === 'deny') {
        return {
          ...evaluated,
          request,
          permissionContextId,
          envelope,
          actionHash: envelope.actionHash,
          trace,
          degraded,
          ...(isFloorDeny
            ? structuredForbidden({
              command: request.metadata?.command || request.pattern,
              head: request.metadata?.commandTokens?.[0] || '',
              reason: evaluated.reason,
            })
            : structuredRuleDeny({
              command: request.metadata?.command || request.pattern,
              reason: evaluated.reason,
              matchedRule: evaluated.matchedRule,
            })),
        };
      }

      const always = (isDestructiveAsk || isHeuristicAsk || isPersistBan || request.metadata?.projectSkill?.confirm === true) ? null : this.rulesStore.findAlways({
        projectRoot: request.projectRoot,
        permission: request.permission,
        pattern: request.pattern,
        tool: request.tool,
        fingerprint: request.fingerprint,
      });
      if (always) {
        this._recordFinalVerdict({
          request,
          evaluated,
          result: { decision: 'allow', source: 'always-rule', class: 'allow', reason: 'Standing permission rule matched' },
          sessionId,
          projectPath: projectRoot || cwd,
        });
        continue;
      }

      // Match Codex's on-request model: a non-dangerous shell command that can
      // be contained should run inside the OS sandbox without interrupting the
      // user. Inline generated source remains non-persistable (so it can never
      // create a broad `python3 -c *` standing rule), but that is separate from
      // whether the first, contained attempt needs approval. Explicit ask rules
      // and degraded policy checks remain authoritative and must still prompt.
      const sandboxableShell = !isDestructiveAsk
        && !degraded
        && !evaluated.matchedRule
        && process.env.MEMDA_UNLISTED_SANDBOX_FIRST !== '0'
        && (request.permission === 'bash' || request.tool === 'run_shell')
        && shellSandbox.sandboxAvailable();
      const sandboxResult = () => ({
        decision: 'allow',
        source: 'sandbox',
        class: evaluated.class,
        requireContainment: process.env.MEMDA_SANDBOX_HONESTY !== '0',
        reason: `Sandboxed run_shell for ${request.permission}/${request.pattern}`,
        request,
        permissionContextId,
        envelope,
        actionHash: envelope.actionHash,
        trace,
        degraded,
      });

      if (!headless && (timeoutMs ?? this.timeoutMs) !== 0 && sandboxableShell) {
        const interactiveSandboxResult = sandboxResult();
        this._recordFinalVerdict({
          request, evaluated, result: interactiveSandboxResult, sessionId, projectPath: projectRoot || cwd,
        });
        return interactiveSandboxResult;
      }

      if (headless || (timeoutMs ?? this.timeoutMs) === 0) {
        // With the OS shell sandbox on, an unlisted shell command is not a dead-end:
        // let it through to the runner, which executes it CONTAINED (writes bounded to
        // the workspace). The hard-denylist already returned 'deny' above, so this only
        // reaches non-destructive commands. A destructive-ask command is NEVER
        // sandbox-auto-allowed — it must always come back to an interactive ask.
        if (isDestructiveAsk) {
          // Headless/automated run with no one to ask: the degenerate case is a
          // structured deny, never an auto-allow — the destructive default is
          // "ask", and there is no user available to answer it.
          const destructiveDenied = {
            decision: 'deny',
            source: 'destructive',
            reason: evaluated.reason || `Permission required for ${request.permission}/${request.pattern}`,
            request,
            permissionContextId,
            envelope,
            actionHash: envelope.actionHash,
            trace,
            degraded,
            ...structuredDestructiveAsk({
              command: request.metadata?.command || request.pattern,
              head: request.metadata?.commandTokens?.[0] || '',
            }),
          };
          this._recordFinalVerdict({ request, evaluated, result: destructiveDenied, sessionId, projectPath: projectRoot || cwd });
          return destructiveDenied;
        }
        const denial = isHeuristicAsk
          ? structuredWrapperAsk({
            command: request.metadata?.command || request.pattern,
            reason: evaluated.reason,
          })
          : structuredShellDenial({
            command: request.metadata?.command || request.pattern,
            reason: `Permission required for ${request.permission}/${request.pattern}`,
          });
        // headlessPolicy 'rules': only `decision === 'ask'` requests reach this
        // branch — a rule that DENIES returns early above (see the
        // `evaluated.decision === 'deny'` block), and an ALLOW rule `continue`s.
        // So the question here is never "what did the rule decide", it is "an
        // explicit rule said this must be ASKED, and there is nobody to ask".
        // Under 'allow' that is silently approved, which is what makes a
        // benchmark unable to observe its own permission rules. Under 'rules'
        // an explicit ask with no answerer is NOT consent: deny it, structured,
        // so the run can see it. A request with no matched rule carries no rule
        // opinion at all, so it still behaves exactly like 'allow'.
        //
        // Scoped ONLY to this branch: the destructive-ask branch above and the
        // sandboxable-shell branch (which cannot reach here when a rule matched,
        // since sandboxableShell already requires `!evaluated.matchedRule`) are
        // untouched.
        const rulesPolicyMatch = this.headlessPolicy === 'rules' ? evaluated.matchedRule : null;
        const rulesPolicyDeny = Boolean(rulesPolicyMatch);
        const rulesPolicyRuleId = rulesPolicyMatch
          ? `${rulesPolicyMatch.permission || ''}:${rulesPolicyMatch.pattern || ''}:${rulesPolicyMatch.action || ''}`
          : null;
        const headlessAllow = sandboxableShell
          || this.headlessPolicy === 'allow'
          || (this.headlessPolicy === 'rules' && !rulesPolicyDeny);
        const headlessResult = sandboxableShell ? sandboxResult() : {
          decision: headlessAllow ? 'allow' : 'deny',
          source: 'headless',
          class: evaluated.class,
          requireContainment: false,
          reason: `Permission required for ${request.permission}/${request.pattern}`,
          request,
          permissionContextId,
          envelope,
          actionHash: envelope.actionHash,
          trace,
          degraded,
          ...(rulesPolicyMatch ? { ruleId: rulesPolicyRuleId, matched: true } : {}),
          ...(!headlessAllow && process.env.MEMDA_SHELL_DENY_STRUCTURED !== '0'
            ? (rulesPolicyDeny
              ? structuredRuleDeny({
                command: request.metadata?.command || request.pattern,
                reason: evaluated.reason,
                matchedRule: rulesPolicyMatch,
              })
              : denial)
            : {}),
        };
        this._recordFinalVerdict({ request, evaluated, result: headlessResult, sessionId, projectPath: projectRoot || cwd });
        return headlessResult;
      }

      let askedEntry = null;
      const pendingReply = this.ask({
        ...request,
        check: request.check,
        sessionId,
        metadata: {
          ...metadata,
          ...request.metadata,
          evaluated,
          permissionSchemaVersion: 2,
          ctmSessionId: metadata.ctmSessionId || metadata.ctm_session_id || sessionId,
          turnId: metadata.turnId || metadata.turn_id || `permission-turn:${permissionContextId}`,
          toolCallId: metadata.toolCallId || metadata.callId || metadata.call_id || `permission-tool:${permissionContextId}`,
          actionHash: envelope.actionHash,
          planHash: request.metadata?.actionPlan?.planHash || evaluated.planHash || envelope.actionHash,
          decisionId: evaluated.decision_id || evaluated.decisionId || envelope.approvalId || `decision_${envelope.actionHash}`,
          ...((isDestructiveAsk || isHeuristicAsk || isPersistBan) ? {
            approvalMessage: isDestructiveAsk
              ? `Memda wants to run a destructive command: ${request.metadata?.command || request.pattern}`
              : `Memda wants approval for a non-persistable command: ${request.metadata?.command || request.pattern}`,
            approvalOptions: ['allow_once', 'deny'],
          } : {}),
        },
        permissionContextId,
        timeoutMs,
        onPermissionAsked: (entry) => {
          askedEntry = entry;
          safelyNotifyPermissionObserver(onPermissionAsked, entry);
        },
        onPermissionRegistering: (entry) => {
          askedEntry = entry;
          safelyNotifyPermissionObserver(onPermissionRegistering, entry);
        },
      });
      if (deferInteractiveWait) {
        return {
          decision: 'wait',
          source: 'pending',
          reason: evaluated.reason || `Permission required for ${request.permission}/${request.pattern}`,
          request,
          permissionContextId,
          envelope,
          actionHash: envelope.actionHash,
          trace,
          degraded,
          waitState: {
            kind: 'approval',
            requestId: askedEntry?.id || null,
            detail: askedEntry || {},
          },
        };
      }
      const reply = await pendingReply;
      await safelyNotifyPermissionObserver(onPermissionResolved, askedEntry, reply);
      if (reply.decision !== 'allow') {
        // reply() (user decision) and _expire() (timeout) already spread the
        // structured destructive-ask/shell-denial fields onto `reply` based on
        // entry.metadata.evaluated.source, so no extra spreading is needed here.
        return { ...reply, request, permissionContextId, envelope, actionHash: envelope.actionHash, trace, degraded };
      }
      approvedReply = reply;
    }

    return {
      decision: 'allow',
      source: approvedReply ? 'user' : 'permissions',
      reason: 'Permission checks passed',
      ...(approvedReply ? {
        reply: approvedReply.reply,
        mode: approvedReply.mode,
        persistRefused: approvedReply.persistRefused || false,
        persistReason: approvedReply.persistReason || '',
        persistMessage: approvedReply.persistMessage || '',
      } : {}),
      permissionContextId, ...require('../tools/project-skill-approval').projectSkillGrantFields(requests), // binds the grant to an approved project-skill definition
      permissionProfile: activePermissionProfile,
      envelope, actionHash: envelope.actionHash, trace, degraded,
    };
  }

  ask({ sessionId = '', permission, pattern = '*', patterns = null, tool = '', fingerprint = '', metadata = {}, permissionContextId = '', timeoutMs, check = null, onPermissionAsked = null, onPermissionRegistering = null } = {}) {
    if (!permission) throw new Error('permission is required');
    const id = `perm_${crypto.randomUUID()}`;
    const contextId = permissionContextId || metadata.permissionContextId || metadata.permission_context_id || createPermissionContextId();
    const effectiveTimeout = timeoutMs ?? this.timeoutMs;

    return new Promise((resolve) => {
      const createdAt = Date.now();
      const schemaVersion = Number(metadata.permissionSchemaVersion || metadata.permission_schema_version || 1) >= 2 ? 2 : 1;
      const approvalOptions = metadata.approvalOptions?.length
        ? metadata.approvalOptions
        : PERSISTABLE_APPROVAL_OPTIONS;
      const canonicalIntent = schemaVersion === 2 ? createPermissionIntent({
        schemaVersion: 2,
        requestId: id,
        permissionContextId: contextId,
        ctmSessionId: String(metadata.ctmSessionId || metadata.ctm_session_id || sessionId),
        memdaSessionId: String(sessionId),
        turnId: String(metadata.turnId || metadata.turn_id || ''),
        toolCallId: String(metadata.toolCallId || metadata.callId || metadata.call_id || ''),
        tool: String(tool),
        actionHash: String(metadata.actionHash || metadata.evaluated?.actionHash || ''),
        planHash: String(metadata.planHash || metadata.actionPlan?.planHash || metadata.evaluated?.planHash || ''),
        decisionId: String(metadata.decisionId || metadata.evaluated?.decision_id || metadata.evaluated?.decisionId || ''),
        approvalOptions,
        createdAtMs: createdAt,
        expiresAtMs: effectiveTimeout > 0 ? createdAt + effectiveTimeout : null,
        revision: 1,
      }) : null;
      const intent = canonicalIntent ? Object.freeze({
        ...canonicalIntent,
        ctmViewSessionId: String(metadata.ctmViewSessionId || metadata.ctmSessionId || metadata.ctm_session_id || sessionId),
        providerTurnId: String(metadata.providerTurnId || metadata.turnId || metadata.turn_id || ''),
        runtimeTurnId: String(metadata.runtimeTurnId || metadata.runtime_turn_id || ''),
      }) : null;
      const timer = null;
      const reasonProjection = permissionReasonProjection(metadata);
      const entry = {
        id,
        sessionId,
        permission,
        pattern,
        patterns: patterns || [pattern],
        tool,
        fingerprint: fingerprint || metadata.fingerprint || '',
        permissionContextId: contextId,
        metadata: { ...metadata, approvalOptions, permissionContextId: contextId },
        // The original check payload, kept so a later rule change (an "always"
        // rule added here OR an allow rule added in CTM's Permission Manager) can
        // RE-EVALUATE this parked request and auto-resolve it — instead of leaving
        // it hung until timeout. See _reEvaluatePending().
        check: check || null,
        schemaVersion,
        intent,
        resolution: null,
        createdAt,
        timer,
        resolve,
        registrationState: 'registering',
        registrationAttempts: 0,
        registrationTimer: null,
        effectiveTimeout,
      };
      this.pending.set(id, entry);
      safelyNotifyPermissionObserver(onPermissionRegistering, publicEntry(entry));
      const registration = {
        schemaVersion,
        requestId: id,
        tool,
        command: (metadata && metadata.command) || '',
        pattern,
        projectPath: (metadata && metadata.projectRoot) || '',
        sessionId,
        reason: reasonProjection.reasonText,
        reasonCode: reasonProjection.reasonCode,
        riskLevel: (metadata && metadata.evaluated && metadata.evaluated.riskLevel) || 'medium',
        actionHash: intent?.actionHash || metadata?.evaluated?.actionHash || '',
        trace: metadata?.evaluated?.trace || [],
        degraded: Boolean(metadata?.evaluated?.degraded),
        scope: metadata?.evaluated?.scope || 'once',
        decisionId: metadata?.evaluated?.decision_id || metadata?.evaluated?.decisionId || '',
        planHash: intent?.planHash || metadata?.actionPlan?.planHash || metadata?.evaluated?.planHash || '',
        parserRevision: metadata?.actionPlan?.parserRevision || '',
        approvalOptions: intent?.approvalOptions || approvalOptions,
        createdAtMs: entry.createdAt,
        expiresAtMs: effectiveTimeout > 0 ? entry.createdAt + effectiveTimeout : null,
        permissionContextId: intent?.permissionContextId || contextId,
        ctmSessionId: intent?.ctmSessionId || '',
        ctmViewSessionId: intent?.ctmViewSessionId || '',
        memdaSessionId: intent?.memdaSessionId || sessionId,
        turnId: intent?.turnId || metadata.turnId || '',
        providerTurnId: intent?.providerTurnId || '',
        runtimeTurnId: intent?.runtimeTurnId || '',
        toolCallId: intent?.toolCallId || metadata.toolCallId || '',
        intentHash: intent?.intentHash || '',
        intentRevision: intent?.revision || 0,
      };
      const publishAfterRegistration = async () => {
        if (!this.pending.has(id) || entry.registrationState === 'registered') return;
        entry.registrationAttempts += 1;
        let required = true;
        try {
          required = Boolean(this.registrationRequired());
        } catch {
          // Registration policy is an authority boundary. A broken policy probe
          // must keep the request non-actionable instead of publishing it early.
          required = true;
        }
        let rowId = 0;
        try {
          rowId = required ? await this.registerEscalation(registration) : 0;
        } catch {
          rowId = null;
        }
        if (!this.pending.has(id)) return;
        if (required && rowId == null) {
          entry.registrationState = 'retrying';
          const retryMs = Math.min(15_000, 500 * (2 ** Math.min(5, entry.registrationAttempts - 1)));
          entry.registrationTimer = setTimeout(publishAfterRegistration, retryMs);
          if (typeof entry.registrationTimer.unref === 'function') entry.registrationTimer.unref();
          return;
        }
        entry.registrationState = 'registered';
        entry.registrationRowId = rowId;
        if (entry.effectiveTimeout > 0 && !entry.timer) {
          entry.timer = setTimeout(() => this._expire(id), entry.effectiveTimeout);
          if (typeof entry.timer.unref === 'function') entry.timer.unref();
        }
        const visibleEntry = publicEntry(entry);
        await safelyNotifyPermissionObserver(onPermissionAsked, visibleEntry);
        this._emit('permission.asked', visibleEntry);
      };
      void publishAfterRegistration();
    });
  }

  reply({
    requestId,
    schemaVersion = 1,
    resolutionId = '',
    expected = null,
    reply,
    decision = '',
    mode = '',
    always = false,
    message = '',
    action = '',
    sandboxAction = '',
    returnOutcome = false,
  } = {}) {
    const entry = this.pending.get(requestId);
    if (!entry) {
      const terminal = _sharedResolved.get(requestId);
      if (!terminal || terminal.expiresAtMs <= Date.now()) {
        if (terminal) _sharedResolved.delete(requestId);
        recordPermissionReplyOutcome('permission_expired');
        return false;
      }
      if (terminal.resolution) {
        let normalized;
        try {
          normalized = normalizePermissionReply({
            schemaVersion,
            resolutionId,
            expected,
            decision,
            mode,
            message,
            sandboxAction: sandboxAction || action,
          });
        } catch {
          recordPermissionReplyOutcome('idempotency_conflict');
          return { ok: false, code: 'idempotency_conflict' };
        }
        const original = terminal.resolution;
        if (normalized.resolutionId !== original.resolutionId) {
          recordPermissionReplyOutcome('permission_already_resolved');
          return { ok: false, code: 'permission_already_resolved' };
        }
        const exactExpected = Object.keys(original.expected).every(
          (field) => normalized.expected[field] === original.expected[field],
        );
        if (normalized.decision !== original.decision || normalized.mode !== original.mode
            || normalized.message !== original.message || normalized.sandboxAction !== original.sandboxAction
            || !exactExpected) {
          recordPermissionReplyOutcome('idempotency_conflict');
          return { ok: false, code: 'idempotency_conflict' };
        }
        recordPermissionReplyOutcome('permission_duplicate');
        return { ok: true, code: 'permission_duplicate', duplicate: true, ...terminal.result };
      }
      return returnOutcome ? { ok: true, duplicate: true, ...terminal.result } : true;
    }
    const normalizedMode = mode || (always ? 'always_project' : '')
      || (reply === 'always' || reply === 'allow_always_project' ? 'always_project'
        : (reply === 'allow_always_user' ? 'always_user' : (reply === 'once' || reply === 'allow_once' ? 'once' : '')));
    const normalizedDecision = decision || (['once', 'always', 'allow_once', 'allow_always_project', 'allow_always_user'].includes(reply) ? 'allow' : 'deny');
    const normalizedReply = normalizedDecision === 'allow'
      ? (normalizedMode === 'always_project' || normalizedMode === 'always_user' ? normalizedMode : 'once')
      : 'reject';
    let resolution = null;
    if (entry.schemaVersion === 2) {
      try {
        resolution = normalizePermissionReply({
          schemaVersion,
          resolutionId,
          expected,
          decision: normalizedDecision,
          mode: normalizedMode || 'once',
          message,
          sandboxAction: sandboxAction || action,
        });
      } catch {
        recordPermissionReplyOutcome('permission_intent_mismatch');
        return { ok: false, code: 'permission_intent_mismatch', field: 'reply' };
      }
      const comparison = comparePermissionIntentExpected(entry.intent, resolution.expected);
      if (!comparison.matches) {
        recordPermissionReplyOutcome('permission_intent_mismatch');
        return { ok: false, code: 'permission_intent_mismatch', field: comparison.field };
      }
      if (entry.resolution) {
        if (entry.resolution.resolutionId !== resolution.resolutionId) {
          recordPermissionReplyOutcome('permission_already_resolved');
          return { ok: false, code: 'permission_already_resolved' };
        }
        recordPermissionReplyOutcome('permission_forwarding');
        return { ok: false, code: 'permission_forwarding' };
      }
      entry.resolution = resolution;
    } else if (process.env.MEMDA_PERMISSION_REPLY_V1_ACCEPT === '0') {
      return { ok: false, code: 'permission_intent_mismatch', field: 'schemaVersion' };
    }
    const entryClass = entry.metadata?.evaluated?.class || '';
    const isDestructiveEntry = entryClass === 'destructive_ask' || entry.metadata?.evaluated?.source === 'destructive';
    const isHeuristicEntry = entryClass === 'heuristic_ask';
    const rejectionDetails = normalizedDecision === 'deny'
      && (entry.permission === 'bash' || entry.tool === 'run_shell')
      && process.env.MEMDA_SHELL_DENY_STRUCTURED !== '0'
      ? (isDestructiveEntry
        ? structuredDestructiveAsk({ command: entry.metadata.command || entry.pattern })
        : (isHeuristicEntry
          ? structuredWrapperAsk({ command: entry.metadata.command || entry.pattern, reason: message || entry.metadata?.evaluated?.reason || '' })
          : structuredShellDenial({ command: entry.metadata.command || entry.pattern, reason: message || '' })))
      : {};
    let persistResult = null;
    if (normalizedReply === 'always_project' || normalizedReply === 'always_user') {
      persistResult = this.rulesStore.persistAlwaysRule({
        scope: normalizedReply === 'always_user' ? 'user' : 'project',
        projectRoot: entry.metadata.projectRoot || '',
        permission: entry.permission,
        tool: entry.tool,
        tokens: entry.metadata.commandTokens || [],
        commandClauses: entry.metadata.commandClauses || [],
        command: entry.metadata.command || entry.pattern,
        metadata: { ...entry.metadata, message },
      });
    }
    const outcome = this._resolveEntry(entry, {
      decision: normalizedDecision, reply: normalizedReply, mode: normalizedMode || 'once', message, source: 'user',
      ...rejectionDetails,
      ...(persistResult?.refused ? {
        persistRefused: true,
        persist_refused: true,
        persistReason: persistResult.reason,
        persist_reason: persistResult.reason,
        persistMessage: `Ran once — cannot be saved as an always rule (${persistResult.reason}).`,
      } : {}),
      ...(action ? { action, sandboxAction: action } : {}),
    }, { resolution });
    if (normalizedReply === 'always_project' || normalizedReply === 'always_user') {
      // Cascade: the new rule may also cover OTHER parked requests in this
      // session (e.g. a prefix rule `du *` covers every pending `du …`). Re-run
      // the full decision against each one and auto-resolve the now-allowed ones,
      // instead of only the exact fingerprint match the old path handled.
      if (!persistResult?.refused) void this._reEvaluatePending({ sessionId: entry.sessionId });
    }
    recordPermissionReplyOutcome('permission_resolved');
    return returnOutcome || entry.schemaVersion === 2
      ? { ok: true, code: 'permission_resolved', ...outcome }
      : true;
  }

  /**
   * Re-evaluate every still-parked request (optionally scoped to one session)
   * and resolve any that a freshly-added rule now allows. This is the self-heal
   * for the "parked forever even though the approver would allow it" class:
   * called after a local "always" reply, and exported as reEvaluatePending() so
   * CTM can call it the instant a matching Permission Manager rule is added.
   * Each pending entry carries its original `check`, so the decision is the same
   * one authorize() makes — no duplicated policy logic.
   */
  async _reEvaluatePending({ sessionId = '' } = {}) {
    for (const entry of [...this.pending.values()]) {
      if (sessionId && entry.sessionId !== sessionId) continue;
      let allow = false;
      // (1) An "always" rule now covering this request (prefix-matched, no
      //     fingerprint filter so it cascades beyond the exact command).
      try {
        const rule = this.rulesStore.findAlways({
          projectRoot: entry.metadata?.projectRoot || '',
          permission: entry.permission,
          pattern: entry.pattern,
          tool: entry.tool,
        });
        if (rule) allow = true;
      } catch (error) {
        errorSink.report('permission-service', 'pending-rule-lookup', error);
      }
      // (2) A static/CTM rule now allowing it (e.g. a new Permission Manager
      //     allow rule, or the read-only allowlist after a config reload).
      if (!allow && entry.check) {
        try {
          const evaluated = await this.evaluatePermission(entry.check);
          if (evaluated && evaluated.decision === 'allow') allow = true;
        } catch (error) {
          errorSink.report('permission-service', 'pending-re-evaluation', error);
        }
      }
      if (allow && this.pending.has(entry.id)) {
        this._resolveEntry(entry, { decision: 'allow', reply: 'always', source: 'cascade' });
      }
    }
  }

  /** Public trigger for the CTM bridge: a rule was added in CTM; re-check parks. */
  reEvaluatePending(opts = {}) {
    return this._reEvaluatePending(opts);
  }

  list({ sessionId = '' } = {}) {
    const out = [];
    for (const entry of this.pending.values()) {
      if (sessionId && entry.sessionId !== sessionId) continue;
      out.push(publicEntry(entry));
    }
    return out;
  }

  // Wired to POST /api/memda/permissions/clear (api-memda.js): CTM
  // calls this from its own turn-finally/watchdog-trip paths once it has
  // already terminalized the DB-side approval rows, so this run's parked
  // `_sharedPending` promises don't outlive a card the browser now shows as
  // expired. `reason` is CTM's true close reason (run_closed/watchdog_quiet/
  // orphan_reconciled/turn_cancelled) and is forwarded into the resolved
  // message so anything reading the resolution (logs, verdict recording) can
  // see WHY, not just that it was cleared.
  clear({ sessionId = '', reason = '' } = {}) {
    const message = reason ? `Permission request cleared (${reason})` : 'Permission request cleared';
    for (const entry of [...this.pending.values()]) {
      if (sessionId && entry.sessionId !== sessionId) continue;
      this._resolveEntry(entry, { decision: 'deny', reply: 'reject', message, source: 'clear' });
    }
  }

  _resolveEntry(entry, result, { resolution = entry.resolution || null } = {}) {
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.registrationTimer) clearTimeout(entry.registrationTimer);
    this.pending.delete(entry.id);
    const resolved = { ...result, permissionContextId: entry.permissionContextId || entry.metadata?.permissionContextId || '' };
    rememberResolvedReply(entry.id, resolved, resolution);
    this._emit('permission.replied', { ...publicEntry(entry), result: resolved });
    const terminalDecision = result.reply === 'timeout' ? 'timeout'
      : (result.decision === 'allow' ? 'approved' : 'deny');
    this._recordVerdict({
      requestId: entry.id,
      tool: entry.tool,
      command: entry.metadata?.command || entry.pattern,
      args: [],
      class: entry.metadata?.evaluated?.class || '',
      decision: terminalDecision,
      reason: result.message || entry.metadata?.evaluated?.reason || '',
      matchedRule: entry.metadata?.evaluated?.matchedRule || null,
      sessionId: entry.sessionId,
      projectPath: entry.metadata?.projectRoot || '',
      source: result.source || 'interactive',
    });
    if (result.persistRefused) {
      this._recordVerdict({
        requestId: entry.id,
        tool: entry.tool,
        command: entry.metadata?.command || entry.pattern,
        class: entry.metadata?.evaluated?.class || '',
        decision: 'refused-persist',
        reason: result.persistReason || 'persist_ban',
        sessionId: entry.sessionId,
        projectPath: entry.metadata?.projectRoot || '',
        source: 'interactive',
      });
    }
    entry.resolve(resolved);
    return resolved;
  }

  _recordVerdict(event) {
    if (process.env.MEMDA_PERMISSION_TELEMETRY === '0' || typeof this.recordPermissionEvent !== 'function') return;
    try {
      Promise.resolve(this.recordPermissionEvent(event)).catch((error) => {
        console.warn('[memda-permission] telemetry observer failed:', error?.message || error);
      });
    } catch (error) {
      console.warn('[memda-permission] telemetry observer failed:', error?.message || error);
    }
  }

  _recordFinalVerdict({ request, evaluated, result, sessionId, projectPath }) {
    const matchedRule = result.matchedRule || evaluated.matchedRule || null;
    this.permissionDecisions.push({
      tool: request?.tool || '',
      target: request?.metadata?.command || request?.pattern || '',
      verdict: result.decision,
      ruleId: matchedRule
        ? `${matchedRule.permission || ''}:${matchedRule.pattern || ''}:${matchedRule.action || ''}`
        : null,
      matched: Boolean(matchedRule),
    });
    this._recordVerdict({
      requestId: '',
      tool: request.tool,
      command: request.metadata?.command || request.pattern,
      args: [],
      class: result.class || evaluated.class || '',
      decision: result.decision,
      reason: result.reason || evaluated.reason || '',
      matchedRule,
      sessionId,
      projectPath,
      source: result.source || 'permission-service',
    });
  }

  _expire(id) {
    const entry = this.pending.get(id);
    if (!entry) return;
    const entryClass = entry.metadata?.evaluated?.class || '';
    const denial = (entry.permission === 'bash' || entry.tool === 'run_shell')
      && process.env.MEMDA_SHELL_DENY_STRUCTURED !== '0'
      ? (entryClass === 'destructive_ask' || entry.metadata?.evaluated?.source === 'destructive'
        ? structuredDestructiveAsk({ command: entry.metadata.command || entry.pattern })
        : (entryClass === 'heuristic_ask'
          ? structuredWrapperAsk({ command: entry.metadata.command || entry.pattern, reason: 'Permission request timed out' })
          : structuredShellDenial({ command: entry.metadata.command || entry.pattern, reason: 'Permission request timed out' })))
      : {};
    this._resolveEntry(entry, {
      decision: 'deny',
      reply: 'timeout',
      message: 'Permission request timed out',
      source: 'timeout',
      ...denial,
    });
  }

  _emit(type, payload) {
    if (this.events?.emit) this.events.emit(type, payload);
  }
}

async function buildToolPermissionRequests(tool, input = {}, { cwd = '', projectRoot = '', sessionId = '', mode = '', goal = '', metadata = {} } = {}) {
  const root = path.resolve(projectRoot || cwd || process.cwd());
  const base = { sessionId, tool, projectRoot: root, metadata: { ...metadata, projectRoot: root } };
  if (!tool) return [];

  if (tool === 'run_shell') {
    const command = input.command || '';
    await initShellParser();
    const analysis = await analyzeShellCommand(command, input.cwd || cwd || root, { projectRoot: root });
    // commandTokens is an array of per-clause token arrays (split on && ; | etc).
    // The whole compound command must be permission-checked clause-by-clause, so
    // pass the full list through to checkPermission; keep the first clause in
    // metadata.commandTokens so the approval fingerprint stays stable.
    const commandClauses = Array.isArray(analysis.actionPlan?.actions)
      ? analysis.actionPlan.actions.map((action) => [action.effectiveExecutable, ...action.effectiveArgv])
      : (Array.isArray(analysis.commandTokens) ? analysis.commandTokens : []);
    const commandTokens = commandClauses.length > 0 ? commandClauses[0] : undefined;
    const pattern = pickShellDisplayPattern(commandClauses, command);
    const cleanupTargets = (analysis.actionPlan?.actions || [])
      .filter((action) => action.kind === 'delete_files')
      .flatMap((action) => (action.fileTargets || []).filter((target) => target.access === 'delete').map((target) => target.path));
    const cleanupMatch = cleanupTargets.length && process.env.MEMDA_SCRATCH_CLEANUP_CAPABILITY !== '0'
      ? defaultRunArtifactRegistry.matchCleanupTargets(cleanupTargets, {
        sessionId,
        turnId: metadata.turnId || '',
        projectRoot: root,
      })
      : { ok: false, capabilities: [] };
    return withApprovalFingerprints([{
      ...base,
      permission: 'bash',
      pattern,
      metadata: {
        ...base.metadata,
        command,
        commandTokens,
        commandClauses,
        actionPlan: analysis.actionPlan || null,
        artifactCapabilities: cleanupMatch.ok ? cleanupMatch.capabilities : [],
        ...(analysis.askReason ? {
          askReason: analysis.askReason,
          approvalMessage: `Memda wants to run ${path.basename(String(commandTokens?.[0] || 'command'))} — not in the built-in allowlist.`,
        } : {}),
        ...(analysis.heuristic ? { heuristic: analysis.heuristic } : {}),
      },
      check: {
        tool: 'run_shell',
        command,
        commandTokens,
        commandClauses,
        actionPlan: analysis.actionPlan || null,
        artifactCleanup: cleanupMatch.ok ? {
          ok: true,
          targets: cleanupTargets,
          capabilities: cleanupMatch.capabilities,
        } : null,
        hardDenyReason: analysis.denied ? analysis.reason : '',
        askReason: analysis.askReason || '',
        heuristic: analysis.heuristic || null,
        projectPath: root,
        sessionId,
        mode,
        goal,
      },
    }], input);
  }

  if (tool === 'read_file') {
    const filePath = resolveInputPath(input.file_path || input.path || '', root);
    return withApprovalFingerprints([fileRequest({ ...base, permission: 'read', pattern: filePath, filePath, mode })], input);
  }

  if (tool === 'write_file' || tool === 'edit_file' || tool === 'multi_edit') {
    const filePath = resolveInputPath(input.file_path || input.path || '', root);
    return withApprovalFingerprints([fileRequest({ ...base, tool, permission: 'edit', pattern: filePath, filePath, mode })], input);
  }

  if (tool === 'delete_file') {
    const filePath = resolveInputPath(input.file_path || input.path || '', root);
    return withApprovalFingerprints([fileRequest({
      ...base,
      tool,
      permission: 'delete_file',
      pattern: filePath,
      filePath,
      mode,
    })], input);
  }

  // Codex deny→ask→allow boundary: a write to a path OUTSIDE the project root. Surfaced
  // as its own permission (always escalates; see ALWAYS_ASK_TOOLS) so the user can
  // approve once / always rather than the write hard-failing.
  if (tool === 'write_outside_root') {
    const target = resolveInputPath(input.file_path || input.path || input.target || '', root);
    return withApprovalFingerprints([{
      ...base,
      tool: 'write_outside_root',
      permission: 'write_outside_root',
      pattern: target,
      metadata: { ...base.metadata, filePath: target, realTool: input.realTool || '', outsideRoot: true },
      check: { tool: 'write_outside_root', command: target, args: [], projectPath: root, sessionId, mode, goal },
    }], input);
  }

  if (tool === 'sandbox_retry') {
    const target = resolveInputPath(input.blocked_path || '', root);
    return withApprovalFingerprints([{
      ...base,
      tool: 'sandbox_retry',
      permission: 'sandbox_retry',
      pattern: target,
      metadata: {
        ...base.metadata,
        command: input.command || '',
        sandboxDenial: {
          backend: input.backend || '',
          blocked_path: target,
          writable_roots: input.writable_roots || [],
        },
        approvalOptions: input.approval_options || [],
      },
      check: { tool: 'sandbox_retry', command: target, args: [], projectPath: root, sessionId, mode, goal },
    }], input);
  }

  if (tool === 'apply_patch') {
    const files = inferPatchPaths(input.patch_text || input.patch || '', root);
    return withApprovalFingerprints(files.map((filePath) => fileRequest({ ...base, tool, permission: 'edit', pattern: filePath, filePath, mode })), input);
  }

  if (tool === 'mcp_call' || String(tool || '').startsWith('mcp__')) {
    const pattern = tool === 'mcp_call'
      ? `${input.server || '*'}.${input.tool || '*'}`
      : String(tool);
    return withApprovalFingerprints([{
      ...base,
      tool,
      permission: 'mcp',
      pattern,
      check: { tool: 'mcp_call', command: pattern, args: input.arguments || input, projectPath: root, sessionId, mode },
    }], input);
  }

  if (tool === 'skill' || tool === 'load_skill' || String(tool || '').startsWith('skill__')) {
    const pattern = tool === 'skill' || tool === 'load_skill'
      ? (input.name || '*')
      : String(tool).replace(/^skill__/, '').replace(/_/g, '-');
    const projectSkillRequest = require('../tools/project-skill-approval').projectSkillPermissionRequest(tool, input, { base, root, sessionId, mode });
    if (projectSkillRequest) return withApprovalFingerprints([projectSkillRequest], input); // a repository command: approval bound to its definition
    return withApprovalFingerprints([{
      ...base,
      tool,
      permission: 'skill',
      pattern,
      check: { tool: 'skill', command: pattern, args: input.arguments || input, projectPath: root, sessionId, mode },
    }], input);
  }

  // open_url/open_app were added to toolRequiresPermission
  // (tool-execution-controller.js) but were absent HERE — buildToolPermissionRequests
  // returned [] for them, and authorize() short-circuits an empty request list to
  // `decision: 'allow', source: 'default'` BEFORE headlessPolicy is ever consulted
  // (see the `requests.length === 0` branch above). That made the gate vacuous:
  // authorize() was reached, but always answered "no permission required". Listed
  // here exactly like applescript/mail_send/etc. so a real request (permission:
  // <tool>, pattern '*') gets built and headlessPolicy actually applies.
  if (['applescript', 'claude_code', 'mail_send', 'mail_reply', 'slack_send_message', 'open_url', 'open_app'].includes(tool)) {
    return withApprovalFingerprints([{
      ...base,
      permission: tool,
      pattern: '*',
      check: { tool, command: '', args: [], projectPath: root, sessionId, mode },
    }], input);
  }
  const classRequests = classGateRequests(tool, { base, root, sessionId, mode }); // Network/write tools without a branch above
  if (classRequests) return withApprovalFingerprints(classRequests, input);
  return [];
}

function fileRequest({ sessionId, tool, projectRoot, permission, pattern, filePath, mode, metadata }) {
  const checkTool = permission === 'read' ? 'read_file' : 'edit_file';
  return {
    sessionId,
    tool,
    projectRoot,
    permission,
    pattern,
    metadata: { ...metadata, filePath, projectRoot },
    check: { tool: checkTool, command: filePath, args: [], projectPath: projectRoot, sessionId, mode },
  };
}

function withApprovalFingerprints(requests, input) {
  return requests.map((request) => {
    const fingerprintInput = approvalFingerprintInput(request, input);
    const fingerprint = approvalFingerprint(fingerprintInput);
    return {
      ...request,
      fingerprint,
      metadata: {
        ...request.metadata,
        fingerprint,
        fingerprintInput,
      },
    };
  });
}

function approvalFingerprintInput(request, input = {}) {
  const base = {
    tool: request.tool || '',
    permission: request.permission || '',
    pattern: request.pattern || '',
    projectRoot: request.projectRoot || '',
  };
  if (request.tool === 'run_shell') {
    return {
      ...base,
      command: request.metadata?.command || input.command || '',
      commandTokens: request.metadata?.commandTokens || [],
    };
  }
  if (request.tool === 'apply_patch') {
    return {
      ...base,
      patchHash: hashValue(input.patch_text || input.patch || ''),
    };
  }
  if (request.permission === 'read' || request.permission === 'edit') {
    return {
      ...base,
      filePath: request.metadata?.filePath || request.pattern || '',
      inputHash: request.permission === 'edit' ? hashValue(input) : '',
    };
  }
  if (request.permission === 'mcp') {
    return {
      ...base,
      server: input.server || '',
      mcpTool: input.tool || request.pattern || '',
      argumentsHash: hashValue(input.arguments || input),
    };
  }
  return {
    ...base,
    inputHash: hashValue(input),
  };
}

function approvalFingerprint(value) {
  return `approval:${hashValue(value).slice(0, 24)}`;
}

function hashValue(value) {
  return crypto.createHash('sha256').update(stableStringify(value)).digest('hex');
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

function resolveInputPath(filePath, root) {
  if (!filePath) return '';
  return path.isAbsolute(filePath) ? path.resolve(filePath) : path.resolve(root, filePath);
}

function publicEntry(entry) {
  return {
    id: entry.id,
    sessionId: entry.sessionId,
    permissionContextId: entry.permissionContextId || entry.metadata?.permissionContextId || '',
    permission: entry.permission,
    pattern: entry.pattern,
    patterns: entry.patterns,
    tool: entry.tool,
    fingerprint: entry.fingerprint || entry.metadata?.fingerprint || '',
    metadata: entry.metadata,
    createdAt: entry.createdAt,
    schemaVersion: entry.schemaVersion || 1,
    intent: entry.intent || null,
    registrationState: entry.registrationState || 'registered',
    actionable: entry.registrationState === 'registered',
    ...permissionReasonProjection(entry.metadata || {}),
  };
}

function createPermissionContextId() {
  return `permctx_${crypto.randomUUID()}`;
}

function getDefaultPermissionService() {
  return new PermissionService();
}

function clearPendingPermissions() {
  for (const entry of _sharedPending.values()) {
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.registrationTimer) clearTimeout(entry.registrationTimer);
  }
  _sharedPending.clear();
  _sharedResolved.clear();
}

module.exports = {
  PermissionService,
  buildToolPermissionRequests,
  approvalFingerprint,
  approvalFingerprintInput,
  createPermissionContextId,
  getDefaultPermissionService,
  clearPendingPermissions,
  getPermissionReplyStats,
  DEFAULT_TIMEOUT_MS,
  WAIT_FOR_REPLY,
  ASSISTANT_SAFE_ALLOW_TOOLS,
};
