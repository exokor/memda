'use strict';
const path = require('path');
const { evaluate, loadPermissionRuleLayers, permissionRuleLayerSignature, wildcardMatch, DEFAULT_RULES, AGENT_RULES } = require('./permission-rules');
const { bashArityPrefix } = require('./shell-analyzer');
const { resolveShellPolicy, SHELL_DENYLIST, SHELL_FORBIDDEN_FLOOR, SHELL_DESTRUCTIVE_ASK, destructiveAskEnabled } = require('./shell-policy');
const { createActionEnvelope, validateActionEnvelope } = require('@memda/shared/permission-kernel');
const errorSink = require('../lib/error-sink');

// Layer 1: NEVER allowed — safety floor (kept for fast-path rejection)
const DENYLIST = SHELL_DENYLIST;

// Tools that always require user approval (kept for backwards compat)
const ALWAYS_ASK_TOOLS = new Set([
  'applescript', 'claude_code', 'mail_send', 'mail_reply', 'slack_send_message',
  // Without this, the
  // `projectTrusted && !ALWAYS_ASK_TOOLS.has(tool)` trust bypass a few lines
  // down auto-allows open_url/open_app whenever the project directory is
  // trusted, before the per-tool ask-default is even reached — the same
  // reason applescript/mail_send/etc. are listed here.
  'open_url', 'open_app',
  // A write to a path OUTSIDE the session's project root (the Codex deny→ask→allow
  // boundary). Listed here so a trusted project dir does NOT auto-allow it — writing
  // outside the workspace always escalates for approval (the user can reply "always"
  // to persist it for that path).
  'write_outside_root',
  'sandbox_retry',
  'delete_file',
]);

// Shell builtins that only navigate / change shell state — harmless on their
// own. Treated as allow ONLY inside per-clause evaluation, where every sibling
// clause of a compound command is independently checked, so a safe `cd` can
// never whitewash a dangerous neighbour (e.g. `cd /x && rm -rf /`).
const NAVIGATION_BUILTINS = new Set(['cd', 'pushd', 'popd', 'dirs']);

const _ACTION_RANK = { allow: 0, ask: 1, deny: 2 };

// The shell parser resolves executables when it can (for example `rm` becomes
// `/bin/rm`). Permission policy is intentionally keyed by command identity,
// not by whichever absolute path the current host resolved, so canonicalize
// the head before applying allow/ask/deny rules. Arguments remain byte-for-byte
// unchanged for action-plan and execution-grant binding.
function canonicalShellPolicyTokens(tokens) {
  if (!Array.isArray(tokens) || tokens.length === 0) return [];
  return [path.basename(String(tokens[0] || '')), ...tokens.slice(1)];
}

function verdictClassForAction(action) {
  return action === 'deny' ? 'rule_deny' : (action === 'ask' ? 'unlisted_ask' : 'allow');
}

/**
 * Evaluate every clause of a (possibly compound) shell command and return the
 * MOST-RESTRICTIVE decision (deny > ask > allow).
 *
 * `clauses` is an array of raw token arrays — one per clause — exactly as
 * produced by analyzeShellCommand().commandTokens (split on &&, ||, ;, |, &).
 * Judging the whole command by its first clause alone is both a usability bug
 * (a leading `cd` forces an ask and parks the agent) and a security hole (an
 * allow-listed first clause masks a destructive trailing clause).
 *
 * @param {string[][]} clauses
 * @param {Array} allRules - merged ruleset (DEFAULT_RULES + agent + user)
 * @returns {{ action: 'allow'|'ask'|'deny', pattern: string, reason: string }}
 */
function resolveLayeredRule(permission, value, layers, { projectLayer = -1, projectTrusted = true } = {}) {
  const rank = { allow: 0, ask: 1, deny: 2 };
  let worst = null;
  for (let index = 0; index < layers.length; index += 1) {
    const layer = Array.isArray(layers[index]) ? layers[index] : [];
    let match = layer.findLast((rule) => wildcardMatch(permission, rule.permission) && wildcardMatch(value, rule.pattern));
    if (match && index === projectLayer && !projectTrusted && match.action === 'allow') {
      match = [...layer].reverse().find((rule) => rule.action !== 'allow'
        && wildcardMatch(permission, rule.permission) && wildcardMatch(value, rule.pattern)) || null;
    }
    if (match && (!worst || rank[match.action] > rank[worst.action])) worst = match;
  }
  return worst
    ? { ...worst, matchedRule: worst }
    : { action: 'ask', permission, pattern: '*', matchedRule: null };
}

function evaluateBashClauses(clauses, rulesOrLayers, options = {}) {
  const layers = Array.isArray(rulesOrLayers?.[0]) ? rulesOrLayers : [rulesOrLayers || []];
  const projectTrusted = options.projectTrusted !== false;
  const shellPolicy = options.shellPolicy || resolveShellPolicy({ projectRoot: options.projectRoot || '', projectTrusted });
  const askEnabled = destructiveAskEnabled();
  let worst = null;
  for (const rawTokens of clauses) {
    const tokens = canonicalShellPolicyTokens(rawTokens);
    if (tokens.length === 0) continue;
    const cmd = tokens[0];
    let action, pattern, reason, source, verdictClass, matchedRule = null;
    if (!askEnabled && DENYLIST.has(cmd)) {
      // Legacy path (flag off): every denylisted head is a hard, unconditional deny.
      action = 'deny';
      pattern = `${cmd} *`;
      reason = `${cmd} is a destructive command`;
      source = 'denylist';
      verdictClass = 'floor';
    } else if (askEnabled && SHELL_FORBIDDEN_FLOOR.has(cmd)) {
      // Immutable floor — never overridable by any rule layer.
      action = 'deny';
      pattern = `${cmd} *`;
      reason = `${cmd} is a forbidden command`;
      source = 'denylist';
      verdictClass = 'floor';
    } else if (askEnabled && SHELL_DESTRUCTIVE_ASK.has(cmd) && options.artifactCleanup?.ok) {
      action = 'allow';
      pattern = `${cmd} *`;
      reason = 'Typed scratch-artifact cleanup capability covers every delete target';
      source = 'artifact-capability';
      verdictClass = 'typed_cleanup_allow';
    } else if (askEnabled && SHELL_DESTRUCTIVE_ASK.has(cmd)) {
      // Destructive default is 'ask'. An explicit user/project rule layer may
      // TIGHTEN this to 'deny', but must never LOOSEN it to 'allow' — so only
      // the override layers (everything past the base/agent layer 0) are
      // consulted, and only a 'deny' match is honored.
      const prefix = bashArityPrefix(tokens);
      pattern = prefix.join(' ') + ' *';
      const overrideLayers = layers.slice(1);
      const resolved = resolveLayeredRule('bash', pattern, overrideLayers, options);
      if (resolved.matchedRule && resolved.action === 'deny') {
        action = 'deny';
        reason = `Rule: bash/${pattern} -> deny`;
        source = 'rules';
        verdictClass = 'rule_deny';
        matchedRule = resolved.matchedRule;
      } else {
        action = 'ask';
        reason = `${cmd} is a destructive command; approval required`;
        source = 'destructive';
        verdictClass = 'destructive_ask';
      }
    } else {
      const prefix = bashArityPrefix(tokens);
      pattern = prefix.join(' ') + ' *';
      const resolved = resolveLayeredRule('bash', pattern, layers, options);
      if (resolved.matchedRule) {
        action = resolved.action;
        reason = `Rule: bash/${pattern} -> ${action}`;
        matchedRule = resolved.matchedRule;
        verdictClass = action === 'deny' ? 'rule_deny' : (action === 'ask' ? 'unlisted_ask' : 'allow');
      } else if (NAVIGATION_BUILTINS.has(cmd) || (prefix.length === 1 && shellPolicy.allow.has(cmd))) {
        action = 'allow';
        reason = `Base policy: bash/${cmd} -> allow`;
        verdictClass = 'allow';
      } else {
        action = 'ask';
        reason = `Rule: bash/${pattern} -> ask`;
        verdictClass = 'unlisted_ask';
      }
      source = 'rules';
    }
    if (!worst || _ACTION_RANK[action] > _ACTION_RANK[worst.action]) {
      worst = { action, pattern, reason, source, class: verdictClass, matchedRule };
      if (action === 'deny') break; // deny is the floor — nothing is more restrictive
    }
  }
  return worst || { action: 'ask', pattern: '*', reason: 'Rule: bash/* -> ask', source: 'rules', class: 'unlisted_ask', matchedRule: null };
}

let _ctmBaseUrl = null;
let _ctmToken = null;
const _userRulesCacheByRoot = new Map();

// How long to wait for CTM's provider-neutral /api/permissions/check endpoint before
// giving up and falling through to the local static rules. Must comfortably cover
// the goal-aligned LLM verifier, whose own budget is BUILTIN_TIMEOUT_MS = 20s in
// packages/ctm/lib/auto-approval-verifier.js. The previous 2s cut the
// verifier off for EVERY medium+ command (anything with a loop, an unknown binary,
// etc.) → the bridge aborted → the agent parked on a static "ask" for routine local
// commands. 25s = 20s verifier cap + network/parse overhead. Env-overridable.
const CTM_APPROVAL_TIMEOUT_MS = Number(process.env.MEMDA_CTM_APPROVAL_TIMEOUT_MS) || 25000;

function configure({ ctmUrl, ctmToken } = {}) {
  _ctmBaseUrl = ctmUrl || null;
  _ctmToken = ctmToken || null;
  _userRulesCacheByRoot.clear();
}

function isCtmPermissionBridgeConfigured() {
  return Boolean(_ctmBaseUrl);
}

// The CTM token rides in `Authorization: Bearer`, never a token query string (it would leak into logs/Referer).
function _ctmAuthHeaders(extra = {}) { return _ctmToken ? { ...extra, Authorization: `Bearer ${_ctmToken}` } : { ...extra }; }

function permissionRuleLayersForRoot(projectPath = '') {
  const root = path.resolve(projectPath || process.cwd());
  const signature = permissionRuleLayerSignature(root);
  const cached = _userRulesCacheByRoot.get(root);
  if (cached && cached.signature === signature) return cached.layers;
  const loaded = loadPermissionRuleLayers(root);
  const layers = { userRules: loaded.userRules, projectRules: loaded.projectRules };
  _userRulesCacheByRoot.set(root, { signature, layers });
  return layers;
}

// ── Per-directory trust ──

/**
 * Check if a project directory is trusted for auto-approval.
 * Trust is scoped to git repo root if inside a repo.
 */
function isDirectoryTrusted(projectPath) {
  if (!projectPath) return false;
  try {
    const brain = require('../lib/brain-events').getBrainCapabilities();
    const raw = brain.getKv('trusted_directories');
    if (!raw) return false;
    const trusted = JSON.parse(raw);
    if (!Array.isArray(trusted)) return false;
    const resolved = path.resolve(projectPath);
    return trusted.some(dir => resolved === dir || resolved.startsWith(dir + path.sep));
  } catch { return false; }
}

/**
 * Add a directory to the trusted list (scoped to git repo root if available).
 */
function trustDirectory(projectPath) {
  if (!projectPath) return;
  const { execFileSync } = require('child_process');
  let trustRoot = path.resolve(projectPath);
  try {
    trustRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: projectPath, timeout: 3000, encoding: 'utf8',
    }).trim();
  } catch { /* expected: `git rev-parse --show-toplevel` exits non-zero when projectPath is not inside a git work tree (or git is missing); trustRoot then stays the resolved projectPath, so the caller trusts exactly the directory it named rather than a repo root. */ }

  const brain = require('../lib/brain-events').getBrainCapabilities();
  const raw = brain.getKv('trusted_directories');
  const trusted = raw ? JSON.parse(raw) : [];
  if (!trusted.includes(trustRoot)) {
    trusted.push(trustRoot);
    brain.setKv('trusted_directories', JSON.stringify(trusted));
  }
}

/**
 * Remove a directory from the trusted list.
 */
function untrustDirectory(projectPath) {
  if (!projectPath) return;
  const { execFileSync } = require('child_process');
  let resolved = path.resolve(projectPath);
  try {
    resolved = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: projectPath, timeout: 3000, encoding: 'utf8',
    }).trim();
  } catch { /* expected: `git rev-parse --show-toplevel` exits non-zero outside a git work tree; `resolved` stays the caller's own path, which is the same key trustDirectory() would have stored in that case, so the untrust still matches. */ }
  const brain = require('../lib/brain-events').getBrainCapabilities();
  const raw = brain.getKv('trusted_directories');
  if (!raw) return;
  const trusted = JSON.parse(raw).filter(d => d !== resolved);
  brain.setKv('trusted_directories', JSON.stringify(trusted));
}

/**
 * Get list of all trusted directories.
 */
function listTrustedDirectories() {
  try {
    const brain = require('../lib/brain-events').getBrainCapabilities();
    const raw = brain.getKv('trusted_directories');
    return raw ? JSON.parse(raw) : [];
  } catch { return []; }
}

/**
 * Check if a tool call is allowed.
 *
 * Accepts extended format with commandTokens and mode:
 * - { tool, command, commandTokens, args, projectPath, sessionId, mode }
 *
 * Returns: { decision: 'allow'|'deny'|'ask', source, reason, ruleId? }
 */
async function evaluateLocalPermission({ tool, command, commandTokens, commandClauses, hardDenyReason, askReason, heuristic, artifactCleanup, args, projectPath, sessionId, mode, goal }) {
  // Layer 1: Hardcoded denylist (safety floor — never overridable)
  if (tool === 'run_shell') {
    if (hardDenyReason) {
      return { decision: 'deny', source: 'denylist', class: 'floor', reason: hardDenyReason, matchedRule: null };
    }
    // Extract first command token for the fast, single-head denylist check.
    // This only judges the FIRST clause's head — compound commands are judged
    // clause-by-clause below via evaluateBashClauses, which is what closes the
    // `&&`-bypass class (a destructive clause hiding behind a benign first one).
    const cmd = commandTokens
      ? canonicalShellPolicyTokens(commandTokens)[0]
      : path.basename(command || '').split(/\s+/)[0];
    if (destructiveAskEnabled()) {
      if (SHELL_FORBIDDEN_FLOOR.has(cmd)) {
        return { decision: 'deny', source: 'denylist', class: 'floor', reason: `${cmd} is a forbidden command`, matchedRule: null };
      }
      if (SHELL_DESTRUCTIVE_ASK.has(cmd) && !artifactCleanup?.ok) {
        return {
          decision: 'ask',
          source: 'destructive',
          class: 'destructive_ask',
          reason: `${cmd} is a destructive command; approval required`,
          approvalOptions: ['allow_once', 'deny'],
        };
      }
    } else if (DENYLIST.has(cmd)) {
      return { decision: 'deny', source: 'denylist', reason: `${cmd} is a destructive command` };
    }
  }

  const projectTrusted = Boolean(projectPath && isDirectoryTrusted(projectPath));
  const agentRules = (mode && AGENT_RULES[mode]) || [];
  const { userRules, projectRules } = permissionRuleLayersForRoot(projectPath || process.cwd());
  const layers = [[...DEFAULT_RULES, ...agentRules], userRules, projectRules];
  const layerOptions = { projectLayer: 2, projectTrusted, projectRoot: projectPath || '', artifactCleanup };
  if (tool === 'project_skill') return require('./project-skill-approval').projectSkillLocalVerdict(command, { resolveRule: (permission, value) => resolveLayeredRule(permission, value, layers, layerOptions) }); // repository-defined command: always ask, never trust-bypassed
  if (tool === 'run_shell' && askReason) {
    const clauses = Array.isArray(commandClauses) ? commandClauses : [];
    const explicit = clauses.length ? evaluateBashClauses(clauses, layers, layerOptions) : null;
    if (explicit?.action === 'deny') {
      return {
        decision: 'deny',
        source: explicit.source || 'rules',
        class: explicit.class || 'rule_deny',
        reason: explicit.reason,
        matchedRule: explicit.matchedRule || null,
      };
    }
    if (explicit?.source === 'destructive') {
      return {
        decision: 'ask', source: 'destructive', class: explicit.class || 'destructive_ask',
        reason: explicit.reason, matchedRule: explicit.matchedRule || null,
      };
    }
    if (heuristic && process.env.MEMDA_VERDICT_AUTHORITY !== '0') {
      return {
        decision: 'ask',
        source: 'heuristic',
        class: 'heuristic_ask',
        reason: askReason,
        matchedRule: null,
        heuristic,
        approvalOptions: ['allow_once', 'deny'],
      };
    }
    if (!explicit || explicit.action === 'ask') {
      // A destructive-ask verdict from a later clause is more specific than the
      // generic "unlisted command" askReason — surface it as such.
      if (explicit && explicit.source === 'destructive') {
        return { decision: 'ask', source: 'destructive', reason: explicit.reason };
      }
      return {
        decision: 'ask',
        source: heuristic ? 'heuristic' : 'allowlist',
        class: heuristic ? 'heuristic_ask' : 'unlisted_ask',
        reason: askReason,
        matchedRule: null,
        ...(heuristic ? { heuristic } : {}),
      };
    }
    return {
      decision: explicit.action,
      source: explicit.source || 'rules',
      class: explicit.class,
      reason: explicit.reason,
      matchedRule: explicit.matchedRule || null,
      ...(explicit.source === 'artifact-capability' ? {
        artifactCapabilities: artifactCleanup?.capabilities || [],
        cleanupTargets: artifactCleanup?.targets || [],
      } : {}),
    };
  }

  if (tool === 'run_shell') {
    // Per-clause evaluation when the full clause list is available. A compound
    // command like `cd ~/x && wc -l f && cat f` must be judged by ALL clauses
    // (most-restrictive wins), not just the first — otherwise a leading `cd`
    // forces an ask (parking the agent) and an allow-listed first clause masks
    // a destructive trailing clause (the `&&`-bypass class).
    if (Array.isArray(commandClauses) && commandClauses.length > 0) {
      const r = evaluateBashClauses(commandClauses, layers, layerOptions);
      return {
        decision: r.action,
        source: r.source || 'rules',
        class: r.class,
        reason: r.reason,
        matchedRule: r.matchedRule || null,
        ...(r.source === 'artifact-capability' ? {
          artifactCapabilities: artifactCleanup?.capabilities || [],
          cleanupTargets: artifactCleanup?.targets || [],
        } : {}),
      };
    }
    // Legacy fallback: only the first clause's tokens (or the raw string) are
    // available. Stay conservative — derive the pattern from BashArity.
    let pattern;
    if (commandTokens && commandTokens.length > 0) {
      const prefix = bashArityPrefix(canonicalShellPolicyTokens(commandTokens));
      pattern = prefix.join(' ') + ' *';
    } else {
      // Legacy format: use first word of command string
      const cmd = path.basename(command || '').split(/\s+/)[0];
      pattern = cmd + ' *';
    }
    const rule = resolveLayeredRule('bash', pattern, layers, layerOptions);
    if (!rule.matchedRule && resolveShellPolicy({ projectRoot: projectPath || '', projectTrusted }).allow.has(commandTokens?.[0] || pattern.split(' ')[0])) {
      return { decision: 'allow', source: 'allowlist', class: 'allow', reason: `Base policy: bash/${pattern} -> allow`, matchedRule: null };
    }
    return {
      decision: rule.action,
      source: 'rules',
      class: rule.action === 'deny' ? 'rule_deny' : (rule.action === 'ask' ? 'unlisted_ask' : 'allow'),
      reason: `Rule: bash/${pattern} -> ${rule.action}`,
      matchedRule: rule.matchedRule || null,
    };
  }

  if (projectTrusted && !ALWAYS_ASK_TOOLS.has(tool)) {
    const value = command || '*';
    const explicit = resolveLayeredRule(tool === 'write_file' || tool === 'edit_file' ? 'edit' : tool, value, layers, layerOptions);
    if (!explicit.matchedRule) return { decision: 'allow', source: 'trust', class: 'allow', reason: `Directory ${projectPath} is trusted`, matchedRule: null };
  }

  if (tool === 'write_file' || tool === 'edit_file') {
    const filePath = command || '';
    const rule = resolveLayeredRule('edit', filePath, layers, layerOptions);
    return { decision: rule.action, source: 'rules', class: rule.action === 'deny' ? 'rule_deny' : (rule.action === 'ask' ? 'unlisted_ask' : 'allow'), reason: `Rule: edit/${path.basename(filePath)} -> ${rule.action}`, matchedRule: rule.matchedRule || null };
  }

  if (tool === 'read_file') {
    const filePath = command || '';
    const rule = resolveLayeredRule('read', filePath, layers, layerOptions);
    return { decision: rule.action, source: 'rules', class: rule.action === 'deny' ? 'rule_deny' : (rule.action === 'ask' ? 'unlisted_ask' : 'allow'), reason: `Rule: read/${path.basename(filePath)} -> ${rule.action}`, matchedRule: rule.matchedRule || null };
  }

  if (tool === 'mcp_call') {
    const pattern = command || '*';
    const rule = resolveLayeredRule('mcp', pattern, layers, layerOptions);
    return { decision: rule.action, source: 'rules', class: verdictClassForAction(rule.action), reason: `Rule: mcp/${pattern} -> ${rule.action}`, matchedRule: rule.matchedRule || null };
  }

  if (tool === 'skill') {
    const pattern = command || '*';
    const rule = resolveLayeredRule('skill', pattern, layers, layerOptions);
    return { decision: rule.action, source: 'rules', class: verdictClassForAction(rule.action), reason: `Rule: skill/${pattern} -> ${rule.action}`, matchedRule: rule.matchedRule || null };
  }

  // Per-tool permission check (always-ask tools and others)
  const rule = resolveLayeredRule(tool, '*', layers, layerOptions);
  if (rule.action !== 'ask') {
    return { decision: rule.action, source: 'rules', class: verdictClassForAction(rule.action), reason: `Rule: ${tool}/* -> ${rule.action}`, matchedRule: rule.matchedRule || null };
  }

  // Check ALWAYS_ASK_TOOLS for backwards compat
  if (ALWAYS_ASK_TOOLS.has(tool)) {
    return { decision: 'ask', source: 'rules', class: 'unlisted_ask', reason: `${tool} requires user approval`, matchedRule: null };
  }

  // Default: allow (internal tools like think, search_memories, etc.)
  return { decision: 'allow', source: 'default', class: 'allow', reason: 'No restrictions', matchedRule: null };
}

function actionEnvelopeForPermission(input) {
  if (input.envelope && validateActionEnvelope(input.envelope).valid) return input.envelope;
  const tool = input.tool || '';
  const command = input.command || '';
  const fileTools = new Set(['read_file', 'write_file', 'edit_file', 'multi_edit', 'apply_patch', 'delete_file', 'write_outside_root']);
  const access = tool === 'read_file' ? 'read' : 'write';
  const mcpParts = tool === 'mcp_call' ? String(command).split('.', 2) : [];
  const args = input.args && typeof input.args === 'object' ? input.args : {};
  const networkTargets = [args.url, args.host, args.hostname].filter(Boolean);
  return createActionEnvelope({
    provider: 'memda',
    actor: 'coding-agent',
    tool,
    command,
    argv: Array.isArray(input.commandTokens) ? input.commandTokens : [],
    cwd: input.cwd || input.projectPath || '',
    projectRoot: input.projectPath || '',
    files: fileTools.has(tool) && command ? [{ path: command, access }] : [],
    networkTargets,
    mcp: { server: mcpParts[0] || '', tool: mcpParts[1] || '' },
    input: { command, args, commandClauses: input.commandClauses || [] },
    sessionId: input.sessionId || '',
    turnId: input.turnId || '',
    callId: input.callId || input.toolCallId || '',
    approvalId: input.approvalId || '',
  });
}

async function checkPermission(input = {}) {
  const local = await evaluateLocalPermission(input);
  const envelope = actionEnvelopeForPermission(input);
  const localTrace = [{
    gate: 'provider-local-policy',
    outcome: local.decision,
    source: local.source || 'memda-local',
    reason: local.reason || '',
  }];

  // A local deny is a provider safety floor. CTM can tighten it but never loosen
  // it, so there is no reason to spend a network round trip before rejecting.
  if (local.decision === 'deny') {
    return { ...local, planHash: input.actionPlan?.planHash || '', actionHash: envelope.actionHash, trace: localTrace, degraded: false, scope: 'once' };
  }

  if (!_ctmBaseUrl) {
    return {
      ...local,
      planHash: input.actionPlan?.planHash || '',
      capability_ids: (local.artifactCapabilities || []).map((capability) => capability.capabilityId),
      actionHash: envelope.actionHash,
      trace: localTrace,
      degraded: false,
      scope: 'once',
    };
  }

  let bridgeSlowTimer = null;
  try {
    if (typeof input.onBridgeSlow === 'function') {
      bridgeSlowTimer = setTimeout(() => {
        try {
          input.onBridgeSlow({
            degraded: true,
            reason: 'CTM permission verification is taking longer than expected',
            elapsedMs: 500,
          });
        } catch (error) {
          errorSink.report('permission-checker', 'bridge-slow-observer', error);
        }
      }, 500);
      bridgeSlowTimer.unref?.();
    }
    const requestV2 = process.env.CTM_PERMISSION_REQUEST_V2 !== '0';
    const body = {
      schema_version: requestV2 && input.actionPlan ? 2 : 1,
      envelope,
      action_plan: requestV2 ? (input.actionPlan || null) : null,
      artifact_capabilities: requestV2 ? (input.artifactCleanup?.capabilities || []) : [],
      tool: input.tool || '',
      command: input.command || '',
      args: input.args || [],
      project_path: input.projectPath || '',
      session_id: input.sessionId || '',
      goal: input.goal || '',
      mode: input.mode || '',
      local_policy: local,
      agent: 'memda',
    };
    const resp = await fetch(`${_ctmBaseUrl}/api/permissions/check`, {
      method: 'POST',
      headers: _ctmAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(CTM_APPROVAL_TIMEOUT_MS),
    });
    if (!resp.ok) throw new Error(`CTM permission kernel returned HTTP ${resp.status || 'error'}`);
    const result = await resp.json();
    if (!result || !result.decision) throw new Error('CTM permission kernel returned no decision');
    const plan = input.actionPlan || null;
    const coverageComplete = Boolean(
      plan
      && result.schema_version === 2
      && result.plan_hash === plan.planHash
      && result.parser_revision === plan.parserRevision
      && Array.isArray(result.coverage)
      && result.coverage.length === plan.actions.length
      && result.coverage.every((entry, index) => entry.action_index === index && entry.decision === 'allow')
    );
    const mandatoryLocalAsk = local.decision === 'ask'
      && (local.class === 'destructive_ask' || local.class === 'heuristic_ask' || local.source === 'project_skill');
    if (result.decision === 'allow' && plan && !coverageComplete) {
      return {
        ...local,
        decision: 'ask',
        class: 'opaque_ask',
        reason: 'CTM permission plan or coverage mismatch',
        planHash: plan.planHash,
        actionHash: envelope.actionHash,
        trace: [...localTrace, {
          gate: 'ctm-kernel', outcome: 'plan_mismatch', source: result.source || 'ctm-kernel',
          reason: 'CTM allow did not prove complete coverage for the submitted action plan',
        }],
        degraded: Boolean(result.degraded),
        scope: 'once',
      };
    }
    if (mandatoryLocalAsk && result.decision === 'allow' && !coverageComplete) {
      return {
        ...local,
        actionHash: envelope.actionHash,
        trace: [...localTrace, {
          gate: 'ctm-kernel',
          outcome: 'allow_ignored',
          source: result.source || 'ctm-kernel',
          reason: 'CTM cannot loosen a mandatory local ask',
        }],
        degraded: Boolean(result.degraded),
        scope: 'once',
      };
    }
    const resultClass = result.class
      || (result.decision === local.decision ? local.class : '')
      || (result.decision === 'allow' ? 'allow'
        : (result.decision === 'deny'
          ? (result.decided_by === 'blocklist' ? 'floor' : 'rule_deny')
          : 'unlisted_ask'));
    return {
      ...result,
      class: resultClass,
      matchedRule: result.matchedRule || result.matched_rule || result.rule_id
        || (result.decision === local.decision ? local.matchedRule : null)
        || null,
      actionHash: result.actionHash || envelope.actionHash,
      planHash: result.plan_hash || plan?.planHash || '',
      trace: Array.isArray(result.trace) ? result.trace : localTrace,
      degraded: Boolean(result.degraded),
      scope: result.scope || 'once',
    };
  } catch (error) {
    const bridgeReason = String(error?.message || 'CTM unavailable');
    return {
      ...local,
      decision: 'ask',
      class: 'degraded_ask',
      reason: `CTM permission bridge unavailable; manual approval required (${bridgeReason})`,
      actionHash: envelope.actionHash,
      trace: [...localTrace, {
        gate: 'ctm-kernel', outcome: 'unavailable', source: 'transport',
        reason: bridgeReason,
      }],
      degraded: true,
      degradedReason: bridgeReason, localVerdict: { decision: local.decision }, // unattended fallback
      scope: 'once',
    };
  } finally {
    if (bridgeSlowTimer) clearTimeout(bridgeSlowTimer);
  }
}

/**
 * Register a parked approval with CTM so it surfaces in the shared "Pending" tab
 * and survives a page reload. Best-effort: when CTM is unreachable the local ask
 * still stands on its own (durable transcript card + WORK bar), so a failure here
 * must never block the turn. Returns the CTM row id, or null.
 */
async function registerEscalation({
  requestId, tool, command, pattern, projectPath, sessionId, reason, riskLevel,
  actionHash = '', trace = [], degraded = false, scope = 'once', decisionId = '',
  schemaVersion = 1, planHash = '', parserRevision = '', approvalOptions = [], createdAtMs = null, expiresAtMs = null,
  permissionContextId = '', ctmSessionId = '', ctmViewSessionId = '', memdaSessionId = '', turnId = '', providerTurnId = '', runtimeTurnId = '', toolCallId = '', intentHash = '', intentRevision = 0,
  reasonCode = '',
}) {
  if (!_ctmBaseUrl || !requestId) return null;
  try {
    const resp = await fetch(`${_ctmBaseUrl}/api/permissions/memda-register`, {
      method: 'POST',
      headers: _ctmAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        schema_version: Number(schemaVersion) >= 2 ? 2 : 1,
        request_id: requestId,
        tool: tool || '',
        command: command || '',
        pattern: pattern || '',
        project_path: projectPath || '',
        session_id: sessionId || '',
        reason: reason || '',
        reason_code: reasonCode || '',
        risk_level: riskLevel || 'medium',
        action_hash: actionHash,
        trace: Array.isArray(trace) ? trace : [],
        degraded: Boolean(degraded),
        scope: scope || 'once',
        decision_id: decisionId,
        plan_hash: planHash,
        parser_revision: parserRevision,
        approval_options: Array.isArray(approvalOptions) ? approvalOptions : [],
        created_at_ms: createdAtMs,
        expires_at_ms: expiresAtMs,
        permission_context_id: permissionContextId,
        ctm_session_id: ctmViewSessionId || ctmSessionId,
        memda_session_id: memdaSessionId,
        turn_id: turnId,
        provider_turn_id: providerTurnId || turnId,
        runtime_turn_id: runtimeTurnId,
        tool_call_id: toolCallId,
        intent_hash: intentHash,
        intent_revision: intentRevision,
        agent: 'memda',
      }),
      signal: AbortSignal.timeout(4000),
    });
    if (resp.ok) {
      const result = await resp.json();
      return result && result.rowId != null ? result.rowId : null;
    }
  } catch (error) {
    errorSink.report('permission-checker', 'escalation-register', error);
  }
  return null;
}

/**
 * Record a permission decision (for learning)
 */
async function recordPermissionEvent({
  requestId = '', tool, command, args, class: verdictClass = '', decision,
  reason = '', matchedRule = null, sessionId, projectPath, source = '',
}) {
  if (!_ctmBaseUrl || process.env.MEMDA_PERMISSION_TELEMETRY === '0') return false;
  try {
    const response = await fetch(`${_ctmBaseUrl}/api/permissions/memda-record`, {
      method: 'POST',
      headers: _ctmAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        request_id: requestId,
        tool,
        command: command || '',
        args: args || [],
        class: verdictClass,
        decision,
        reason,
        matched_rule: matchedRule,
        source,
        session_id: sessionId || '',
        project_path: projectPath || '',
        agent: 'memda',
      }),
      signal: AbortSignal.timeout(2000),
    });
    if (!response.ok) {
      console.warn(`[memda-permission] telemetry write failed: HTTP ${response.status || 'error'}`);
      return false;
    }
    return true;
  } catch (error) {
    console.warn('[memda-permission] telemetry write failed:', error?.message || error);
    return false;
  }
}

module.exports = {
  checkPermission, recordPermissionEvent, registerEscalation, configure, isCtmPermissionBridgeConfigured,
  evaluateBashClauses,
  resolveLayeredRule, permissionRuleLayersForRoot,
  DENYLIST, ALWAYS_ASK_TOOLS, NAVIGATION_BUILTINS,
  isDirectoryTrusted, trustDirectory, untrustDirectory, listTrustedDirectories,
};
