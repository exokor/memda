'use strict';

// Codex MCP permission form:
//
//   Calling memda.memda_memory_status({})
//   Field 1/1 ...
//   Allow the memda MCP server to run tool "memda_memory_status"?
//   1. Allow
//   2. Allow for this session
//   3. Always allow
//   4. Cancel
//   enter to submit | esc to cancel
//
// The question's actor is structural, not a fixed list: "the <server> MCP
// server" (ordinary MCP server), "this app" (server `codex_apps`, connector
// unnamed) or the connector's display name (e.g. "Google Drive", also server
// `codex_apps`). The echo line may carry no "({...})" argument list.

const {
  parseApprovalQuestion,
  parseCallingEcho,
  extractMcpServerTool,
} = require('./codex-mcp-extract');
const ALLOW_RE = /^\s*[❯›> ]?\s*1\.\s*Allow\b/i;
// At least one of the "remember this" options — the structural twin of "1. Allow"
// that distinguishes a live MCP approval menu from a stray "Allow" in prose.
const ALLOW_VARIANT_RE = /^\s*[❯›> ]?\s*\d+\.\s*(Allow for this session|Always allow)\b/i;
const OPTION_RE = /^\s*[❯›> ]?\s*(\d+)\.\s*(Allow for this session|Always allow|Allow|Cancel)\b/i;

function parseOptions(lines) {
  const out = {
    allowShortcut: '1',
    sessionShortcut: null,
    alwaysShortcut: null,
    cancelShortcut: null,
  };

  for (const line of lines) {
    const match = line.match(OPTION_RE);
    if (!match) continue;
    const index = match[1];
    const label = match[2].toLowerCase();
    if (label === 'allow for this session') out.sessionShortcut = index;
    else if (label === 'always allow') out.alwaysShortcut = index;
    else if (label === 'allow') out.allowShortcut = index;
    else if (label === 'cancel') out.cancelShortcut = index;
  }
  return out;
}

module.exports = {
  id: 'codex-mcp',
  name: 'Codex MCP Permission',

  detect(text) {
    const lines = String(text || '').split('\n').map(l => l.trim()).filter(Boolean);
    if (lines.length < 3) return false;

    // The MCP question ("Allow <actor> to run tool …?") or the
    // "Calling server.tool" echo is the strongest, most stable signal. Codex's
    // footer hint ("enter to submit | esc to cancel") was DROPPED in newer builds
    // (0.142.x) — anchoring detection on that cosmetic string silently broke every
    // MCP auto-approval when the UI changed, so it is no longer used at all. Detect
    // on the invariant structure instead.
    const hasQuestion = lines.some(l => parseApprovalQuestion(l) || parseCallingEcho(l));
    if (!hasQuestion) return false;

    // Require a LIVE Allow-option block near the viewport bottom: "1. Allow" plus at
    // least one "remember this" variant. Scanning only the tail avoids firing on a
    // scrolled-off / historical prompt. Trailing option descriptions
    // ("1. Allow   Run the tool and continue.") and a missing "4. Cancel" — both new
    // in 0.142.x — are tolerated because the labels match on a word boundary.
    const tail = lines.slice(-12);
    return tail.some(l => ALLOW_RE.test(l)) && tail.some(l => ALLOW_VARIANT_RE.test(l));
  },

  parse(text) {
    const lines = String(text || '').split('\n').map(l => l.trim()).filter(Boolean);
    const mcp = extractMcpServerTool(lines);
    if (!mcp) return null;

    let allowIdx = -1;
    for (let i = 0; i < lines.length; i++) {
      if (ALLOW_RE.test(lines[i])) { allowIdx = i; break; }
    }
    if (allowIdx < 0) return null;

    const options = parseOptions(lines.slice(allowIdx, allowIdx + 8));
    const ctxAnchor = mcp.questionIdx >= 0 ? mcp.questionIdx : allowIdx;
    const ctxStart = Math.max(0, ctxAnchor - 5);
    const ctxEnd = Math.min(lines.length, allowIdx + 8);
    const command = `${mcp.server}.${mcp.tool}({})`;

    return {
      toolName: 'MCP',
      command: command.slice(0, 2000),
      warning: '',
      fullContext: lines.slice(ctxStart, ctxEnd).join('\n').slice(0, 2000),
      hasAllowAll: !!options.sessionShortcut,
      approveShortcut: options.allowShortcut,
      approveAllShortcut: options.sessionShortcut,
      alwaysAllowShortcut: options.alwaysShortcut,
      cancelShortcut: options.cancelShortcut,
      mcpServer: mcp.server,
      mcpTool: mcp.tool,
      providerId: 'codex-mcp',
    };
  },

  approveKeystroke(ctx) {
    return ctx.approveAllShortcut || ctx.approveShortcut || '1';
  },

  approveAllKeystroke(ctx) {
    return ctx.approveAllShortcut || null;
  },

  denyKeystroke(ctx) {
    return /^[1-9]$/.test(ctx?.cancelShortcut || '') ? ctx.cancelShortcut : null;
  },

  requiresEnter: true,

  classifyNonApproval(text) {
    const tail = String(text || '').split('\n').slice(-10).join('\n');
    if (/\besc to interrupt\b/i.test(tail)) return 'busy';
    if (/^\s*›\s+\S/m.test(tail)) return 'composer';
    return 'unknown';
  },
};
