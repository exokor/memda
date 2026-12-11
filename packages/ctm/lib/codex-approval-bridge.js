'use strict';

const path = require('node:path');

// Codex app-server approval bridge.
//
// Codex (OpenAI CLI) exposes a JSON-RPC app-server over stdio. When the agent wants to
// run a command or apply a patch it sends the CLIENT a server-initiated REQUEST and
// BLOCKS the turn until the client answers with a decision keyed by the request id.
// This is Codex's analog of Claude's PreToolUse hook — structured, bound to the exact
// tool call, no PTY scrape, no TOCTOU.
//
// Verified against codex-cli 0.132.0. The binary is mid-migration: it emits TWO protocol generations depending
// on what the client negotiates, so a robust bridge handles BOTH:
//   v2 (current):  item/commandExecution/requestApproval, item/fileChange/requestApproval,
//                  item/permissions/requestApproval  — decisions camelCase
//                  (accept | acceptForSession | decline | cancel)
//   legacy:        execCommandApproval, applyPatchApproval — decisions snake_case
//                  (approved | approved_for_session | denied | abort)
//
// This module is PURE (no child process / no I/O) so it unit-tests the exact wire
// mapping. The stdio client that drives a real `codex app-server` composes these.

// Recognize an incoming server→client method as an approval request and normalize it
// to { kind, protocol, context } for the shared decideApproval cascade. Returns null
// for non-approval methods (notifications, other requests).
//   kind:     'command' | 'patch' | 'interaction'
//   protocol: 'v2' | 'legacy'   (decides the response vocabulary)
//
// `item/permissions/
// requestApproval` is classified 'interaction', never 'permissions' — the response
// Codex expects is `{permissions, scope, strictAutoReview?}` (v2/PermissionsRequestApprovalResponse.ts),
// which has no typed builder here yet. Bridging it as a fake `{decision:'accept'}` (the
// the earlier bug) is a malformed frame Codex would reject. Classifying it 'interaction'
// makes lib/codex-app-server-proxy.js's `kind !== 'interaction'` gate skip it entirely —
// the proxy forwards the raw request/response bytes untouched, same as user_input and
// mcp_elicitation, until a typed builder exists.
//   context:  { toolName, command, warning, fullContext }  (decideApproval input)
function _object(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {};
}

function _array(value) {
  return Array.isArray(value) ? value.map(item => (
    item && typeof item === 'object' ? { ...item } : item
  )) : [];
}

function _request(method, params, extra = {}) {
  return {
    method,
    itemId: String(params.itemId || ''),
    threadId: String(params.threadId || params.conversationId || ''),
    turnId: String(params.turnId || ''),
    approvalId: String(params.approvalId || params.callId || ''),
    startedAtMs: Math.max(0, Number(params.startedAtMs) || 0),
    kind: String(params.kind || ''),
    command: Array.isArray(params.command) ? params.command.join(' ') : String(params.command || ''),
    cwd: String(params.cwd || ''),
    environmentId: String(params.environmentId || ''),
    commandActions: _array(params.commandActions),
    networkApprovalContext: _object(params.networkApprovalContext),
    proposedExecpolicyAmendment: _object(params.proposedExecpolicyAmendment),
    proposedNetworkAmendments: _array(params.proposedNetworkAmendments),
    grantRoot: String(params.grantRoot || ''),
    requestedPermissions: _array(params.requestedPermissions),
    reason: String(params.reason || ''),
    ...extra,
  };
}

function _shellQuote(value) {
  const text = String(value);
  if (!text) return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(text)) return text;
  return `'${text.replace(/'/g, `'"'"'`)}'`;
}

function _serializeArgv(argv) {
  return argv.map(_shellQuote).join(' ');
}

function parseCodexApprovalRequest(method, params = {}) {
  switch (method) {
    case 'item/commandExecution/requestApproval': {
      const wireCommand = typeof params.command === 'string' ? params.command : '';
      const command = wireCommand || _joinActions(params.commandActions);
      const cwd = String(params.cwd || '');
      const commandValid = wireCommand.trim().length > 0;
      const cwdValid = path.isAbsolute(cwd);
      const hasNetworkContext = Object.keys(_object(params.networkApprovalContext)).length > 0
        || _array(params.proposedNetworkAmendments).length > 0;
      const hasExecutionEnvironment = String(params.environmentId || '').length > 0;
      return {
        kind: 'command', protocol: 'v2',
        context: { ..._ctx('Bash command', command, params.reason), command, cwd },
        request: { ..._request(method, params), command },
        semanticCommand: {
          command, analysisCommand: command, cwd, shellDialect: 'bash',
          sourceComplete: commandValid && cwdValid && !hasNetworkContext && !hasExecutionEnvironment,
          reasonCode: !commandValid ? 'structured_command_missing'
            : !cwdValid ? 'structured_cwd_invalid'
              : hasNetworkContext ? 'structured_network_context_unmodeled'
                : hasExecutionEnvironment ? 'structured_execution_environment_unmodeled' : '',
          sourceKind: 'codex_v2_canonical_argv',
        },
      };
    }
    case 'item/fileChange/requestApproval': {
      return {
        kind: 'patch', protocol: 'v2',
        context: _ctx('Edit', _grantRootLabel(params.grantRoot) || 'apply file changes', params.reason),
        request: _request(method, params),
      };
    }
    case 'item/permissions/requestApproval': {
      return {
        kind: 'interaction', protocol: 'v2', interactionType: 'permissions_request',
        context: _ctx('Permissions', String(params.reason || 'permission escalation'), params.reason),
        request: _request(method, params),
      };
    }
    case 'item/tool/requestUserInput': {
      const questions = _array(params.questions);
      return {
        kind: 'interaction', protocol: 'v2', interactionType: 'user_input',
        context: _ctx('User input', String(params.message || 'provider requested input'), params.reason),
        request: _request(method, params, { questions }),
      };
    }
    case 'mcpServer/elicitation/request': {
      return {
        kind: 'interaction', protocol: 'v2', interactionType: 'mcp_elicitation',
        context: _ctx('MCP elicitation', String(params.message || 'MCP server requested input'), params.reason),
        request: _request(method, params, {
          serverName: String(params.serverName || ''),
          requestId: String(params.requestId || ''),
          message: String(params.message || ''),
        }),
      };
    }
    case 'execCommandApproval': {
      const rawArgv = Array.isArray(params.command) ? params.command : [];
      const argvValid = rawArgv.length > 0 && rawArgv.every(value => typeof value === 'string');
      const argv = rawArgv.map(String);
      const command = argv.length ? argv.join(' ') : String(params.command || '');
      const cwd = String(params.cwd || '');
      const cwdValid = path.isAbsolute(cwd);
      const shell = argv.length === 3 && ['/bin/bash', '/bin/zsh', '/bin/sh'].includes(argv[0])
        && ['-c', '-lc'].includes(argv[1]);
      const shellDialect = shell ? path.basename(argv[0]) : 'bash';
      return {
        kind: 'command', protocol: 'legacy',
        context: { ..._ctx('Bash command', command, params.reason), command, argv, cwd },
        request: { ..._request(method, params), command },
        semanticCommand: {
          command, canonicalCommand: _serializeArgv(argv),
          analysisCommand: shell ? argv[2] : _serializeArgv(argv), argv, cwd, shellDialect,
          sourceComplete: argvValid && cwdValid,
          reasonCode: !argvValid ? 'structured_argv_invalid' : (!cwdValid ? 'structured_cwd_invalid' : ''),
          sourceKind: shell ? 'codex_legacy_shell_script_argv' : 'codex_legacy_exact_argv',
        },
      };
    }
    case 'applyPatchApproval': {
      const files = params.fileChanges && typeof params.fileChanges === 'object'
        ? Object.keys(params.fileChanges) : [];
      const command = files.length ? `apply patch to ${files.join(', ')}` : 'apply patch';
      return {
        kind: 'patch', protocol: 'legacy',
        context: _ctx('Edit', command.slice(0, 2000), params.reason),
        request: _request(method, params, { fileChanges: _object(params.fileChanges) }),
      };
    }
    default:
      return null;
  }
}

// Map our shared decideApproval() result to the JSON-RPC result VALUE Codex expects.
// decideApproval returns { decision: 'allow' | 'ask', decidedBy,... }. Codex has no
// "park" — for an 'ask' (human-needed) the caller decides whether to hold the response
// (durable approval) or deny. This pure mapper covers the terminal decisions:
//   allow → v2 'accept'          / legacy 'approved'
//   deny  → v2 'decline'         / legacy {denied:{rejection}}   (continue the turn, try alternative)
//   abort → v2 'cancel'          / legacy 'abort'     (deny + interrupt the whole turn)
// `decision` is one of 'allow' | 'deny' | 'abort'.
//
// fixture-verified
// against (see
// tests/fixtures/codex-app-server-0.150.1/, generated by
// bin/generate-codex-approval-fixtures.js):
//   - ReviewDecision.ts (legacy): the `denied` variant is a single-key OBJECT,
//     `{ denied: { rejection: string } }` — a bare `"denied"` string (the earlier bug)
//     is not a valid ReviewDecision and Codex would fail to deserialize it.
//   - v2/CommandExecutionApprovalDecision.ts: `acceptWithExecpolicyAmendment` and
//     `applyNetworkPolicyAmendment` are single-key objects whose value is itself a
//     NESTED object with a snake_case field (`execpolicy_amendment` /
//     `network_policy_amendment`) — emitting `execpolicyAmendment`/`networkPolicyAmendment`
//     as SIBLING camelCase fields next to `decision` (the earlier bug) drops the
//     amendment payload entirely (Codex only reads it out of the nested slot).
function buildCodexApprovalResponse(decision, protocol, payload = {}) {
  const v2 = protocol !== 'legacy';
  const table = v2
    ? {
        allow: 'accept',
        allow_session: 'acceptForSession',
        deny: 'decline',
        abort: 'cancel',
      }
    : { allow: 'approved', deny: 'denied', abort: 'abort' };
  if (v2 && decision === 'allow_execpolicy_amendment') {
    const amendment = _object(payload.execpolicyAmendment);
    return Object.keys(amendment).length
      ? { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: amendment } } }
      : { decision: 'decline' };
  }
  if (v2 && decision === 'apply_network_policy_amendment') {
    const amendment = _object(payload.networkPolicyAmendment);
    return Object.keys(amendment).length
      ? { decision: { applyNetworkPolicyAmendment: { network_policy_amendment: amendment } } }
      : { decision: 'decline' };
  }
  const value = table[decision] || (v2 ? 'decline' : 'denied');
  if (!v2 && value === 'denied') {
    const rejection = String(payload.rejection || payload.reason || 'Declined by CTM policy').slice(0, 2000);
    return { decision: { denied: { rejection } } };
  }
  return { decision: value };
}

// Convenience: turn a decideApproval verdict object into the Codex response value.
// Blocklist/dangerous → 'deny' (Codex has no hard-deny that also refuses to retry; the
// caller may prefer 'abort' for truly dangerous). Default: allow→accept, else decline.
function decisionFromVerdict(verdict) {
  if (verdict && verdict.decision === 'allow') return 'allow';
  if (verdict && verdict.decidedBy === 'blocklist') return 'abort';
  return 'deny';
}

function _ctx(toolName, command, reason) {
  const warning = reason ? String(reason).slice(0, 500) : '';
  return { toolName, command: String(command || '').slice(0, 2000), warning, fullContext: String(command || '').slice(0, 2000) };
}

function _joinActions(actions) {
  if (!Array.isArray(actions)) return '';
  return actions.map((a) => (a && (a.command || a.cmd || a.type)) || '').filter(Boolean).join(' ; ').slice(0, 2000);
}

function _grantRootLabel(grantRoot) {
  return grantRoot ? `grant write access under ${grantRoot}` : '';
}

module.exports = {
  parseCodexApprovalRequest,
  buildCodexApprovalResponse,
  decisionFromVerdict,
};
