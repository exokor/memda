'use strict';

const path = require('node:path');

const DENIAL_CODE = 'MEMDA_SHELL_UNLISTED_DENIED';

function commandHead(command = '') {
  const token = String(command || '').trim().split(/\s+/)[0] || '';
  return path.basename(token.replace(/^["']|["']$/g, ''));
}

function structuredShellDenial({ command = '', reason = '' } = {}) {
  const head = commandHead(command);
  const askReason = `${head || 'This command'} is not in the built-in allowlist. Allow it once, add a scoped rule, or deny it.`;
  return {
    code: DENIAL_CODE,
    class: 'unlisted_ask',
    error: reason || askReason,
    reason: reason || askReason,
    askReason,
    command_head: head,
    approval_options: [
      { action: 'allow_once', label: 'Allow once' },
      { action: 'allow_always_project', label: `Always allow ${head || 'command'} * in this project` },
      { action: 'allow_always_user', label: `Always allow ${head || 'command'} * for me` },
    ],
    needs_attention: true,
    guidance: DENIAL_GUIDANCE_SENTENCE,
  };
}

function structuredShellDenialError(options = {}) {
  const details = structuredShellDenial(options);
  const error = new Error(details.error);
  Object.assign(error, details);
  return error;
}

const DESTRUCTIVE_ASK_CODE = 'MEMDA_SHELL_DESTRUCTIVE_ASK';
const FORBIDDEN_CODE = 'MEMDA_SHELL_FORBIDDEN';
const WRAPPER_ASK_CODE = 'MEMDA_SHELL_WRAPPER_ASK';
const CONTAINMENT_UNAVAILABLE_CODE = 'MEMDA_SHELL_CONTAINMENT_UNAVAILABLE';
const GRANT_GATE_CODE = 'MEMDA_SHELL_GRANT_GATE';
const INVALID_ARGS_CODE = 'MEMDA_SHELL_INVALID_ARGS';
const RULE_DENY_CODE = 'MEMDA_PERMISSION_RULE_DENY';
const DENIAL_GUIDANCE_SENTENCE = 'Find a reasonable alternative; do not evade the policy. If this command is essential, it is parked for the user.';

function structuredWrapperAsk({ command = '', reason = '' } = {}) {
  const head = commandHead(command);
  const askReason = reason || `${head || 'This interpreter wrapper'} requires approval`;
  return {
    code: WRAPPER_ASK_CODE,
    class: 'heuristic_ask',
    command_head: head,
    reason: askReason,
    askReason,
    approval_options: ['allow_once', 'deny'],
    persist_ban: true,
    needs_attention: true,
    guidance: DENIAL_GUIDANCE_SENTENCE,
  };
}

function structuredContainmentUnavailable({ command = '' } = {}) {
  const head = commandHead(command);
  const reason = `Required shell containment is unavailable for ${head || 'this command'}`;
  return {
    code: CONTAINMENT_UNAVAILABLE_CODE,
    class: 'unlisted_ask',
    command_head: head,
    reason,
    askReason: reason,
    approval_options: ['allow_once', 'deny'],
    needs_attention: true,
    guidance: DENIAL_GUIDANCE_SENTENCE,
  };
}

function structuredContainmentUnavailableError(options = {}) {
  const details = structuredContainmentUnavailable(options);
  const error = new Error(details.reason);
  Object.assign(error, details);
  return error;
}

function structuredGrantGate({ command = '', grantReason = 'no_grant' } = {}) {
  const reason = `Shell execution authorization is incomplete (${grantReason})`;
  return {
    code: GRANT_GATE_CODE,
    class: 'grant_gate',
    command_head: commandHead(command),
    reason,
    askReason: reason,
    grant_reason: grantReason,
    approval_options: ['allow_once', 'deny'],
    needs_attention: true,
    guidance: DENIAL_GUIDANCE_SENTENCE,
  };
}

function structuredGrantGateError(options = {}) {
  const details = structuredGrantGate(options);
  const error = new Error(details.reason);
  Object.assign(error, details);
  return error;
}

function structuredInvalidArgs() {
  const reason = 'Invalid run_shell arguments: put shell redirection, pipes, and heredocs in the command string; use file tools for source writes.';
  return {
    code: INVALID_ARGS_CODE,
    class: 'invalid_args',
    reason,
    approval_options: [],
    needs_attention: false,
    guidance: DENIAL_GUIDANCE_SENTENCE,
  };
}

function structuredInvalidArgsError() {
  const details = structuredInvalidArgs();
  const error = new Error(details.reason);
  Object.assign(error, details);
  return error;
}

function structuredRuleDeny({ command = '', reason = '', matchedRule = null } = {}) {
  return {
    code: RULE_DENY_CODE,
    class: 'rule_deny',
    command_head: commandHead(command),
    reason: reason || 'Denied by an explicit permission rule',
    matched_rule: matchedRule,
    approval_options: [],
    needs_attention: false,
    guidance: DENIAL_GUIDANCE_SENTENCE,
  };
}

// A SHELL_DESTRUCTIVE_ASK head (rm, kill, chmod, ...) that parked for
// interactive approval and was NOT granted. Distinct from structuredShellDenial
// (unlisted commands) — approval_options is the flat ['allow_once','deny'] set
// the destructive lane offers, not the generalized always-allow set.
function structuredDestructiveAsk({ command = '', head = '' } = {}) {
  const resolvedHead = head || commandHead(command);
  return {
    code: DESTRUCTIVE_ASK_CODE,
    class: 'destructive_ask',
    command_head: resolvedHead || '',
    needs_attention: true,
    askReason: `${resolvedHead || 'This command'} is a destructive command; Memda must ask before running it`,
    approval_options: ['allow_once', 'deny'],
    guidance: DENIAL_GUIDANCE_SENTENCE,
    ...(/^(rm|rmdir)$/.test(resolvedHead || '')
      ? { remediation: 'Use delete_file for single project files; it requests approval and enforces the project boundary.' }
      : {}),
  };
}

function structuredDestructiveAskError(options = {}) {
  const details = structuredDestructiveAsk(options);
  const error = new Error(details.askReason);
  Object.assign(error, details);
  return error;
}

// A SHELL_FORBIDDEN_FLOOR head (sudo, dd, mkfs, ...) — an immutable
// hard deny that no approval can override. needs_attention is false and
// approval_options is empty: there is nothing for the user to approve.
// `reason` (optional) preserves the analyzer's own message verbatim — it names
// the SPECIFIC clause head that tripped the floor (e.g. `sudo` in
// `cat f | sudo tee /etc/hosts`), which `head`/`command` alone can't recover
// once the raw command string's first token isn't the offending one.
function structuredForbidden({ command = '', head = '', reason = '' } = {}) {
  const resolvedHead = head || commandHead(command);
  return {
    code: FORBIDDEN_CODE,
    class: 'floor',
    command_head: resolvedHead || '',
    needs_attention: false,
    reason: reason || `Denied: ${resolvedHead || 'command'} (forbidden operation — cannot be approved)`,
    approval_options: [],
    guidance: DENIAL_GUIDANCE_SENTENCE,
  };
}

function structuredForbiddenError(options = {}) {
  const details = structuredForbidden(options);
  const error = new Error(details.reason);
  Object.assign(error, details);
  return error;
}

module.exports = {
  DENIAL_CODE,
  DESTRUCTIVE_ASK_CODE,
  FORBIDDEN_CODE,
  WRAPPER_ASK_CODE,
  CONTAINMENT_UNAVAILABLE_CODE,
  GRANT_GATE_CODE,
  INVALID_ARGS_CODE,
  RULE_DENY_CODE,
  DENIAL_GUIDANCE_SENTENCE,
  commandHead,
  structuredShellDenial,
  structuredShellDenialError,
  structuredDestructiveAsk,
  structuredDestructiveAskError,
  structuredForbidden,
  structuredForbiddenError,
  structuredWrapperAsk,
  structuredContainmentUnavailable,
  structuredContainmentUnavailableError,
  structuredGrantGate,
  structuredGrantGateError,
  structuredInvalidArgs,
  structuredInvalidArgsError,
  structuredRuleDeny,
};
