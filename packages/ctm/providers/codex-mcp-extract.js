'use strict';

// Shared extraction of the (server, tool) pair from Codex MCP approval prompts.
//
// Codex builds the approval question with
//   format!("Allow {actor} to run tool \"{tool_name}\"?")
// (codex-rs/core/src/mcp_tool_call.rs), where `actor` is one of
//   - "the <server> MCP server"  — an ordinary MCP server (e.g. "the memda MCP server"),
//   - "this app"                 — the built-in app/connector server, connector unnamed,
//   - the connector's display name, e.g. "Google Drive" — also server `codex_apps`.
// Two on-screen shapes carry the verb:
//   'Allow <actor> to run tool "<tool>"?'              → parseApprovalQuestion
//   "Calling <qualified>"  (with or without "({...})") → parseCallingEcho
//
// The actor is matched STRUCTURALLY: "the <x> MCP server" / "this app" /
// anything else. It is never checked against a list of connector names — new
// connectors must not need a code change to be recognized.
//
// Reused by providers/codex-mcp.js (the specific handler), providers/codex.js
// (the generic fallback) AND workers/state-detectors/codex.js. This keeps the
// MCP verb visible even when the specific codex-mcp parser doesn't fire — e.g. a
// viewport-wrapped prompt that drops the "enter to submit" anchor falls back to
// codex.js, which would otherwise emit a bare toolName='MCP' with no verb,
// hiding read-only calls (search_graph, get_*) from the read/write classifier
// and stranding them on a manual banner.

// The built-in app/connector MCP server id (codex-rs/codex-mcp/src/mcp/mod.rs).
const CODEX_APPS_SERVER = 'codex_apps';

// 'Allow <actor> to run tool "<tool>"?' → the two captures. Anchored at the line
// start (that guards against prose that merely mentions the question) but tolerant
// of leading UI decoration: Codex's ratatui borders/footers paint box, bullet and
// cursor glyphs before the text ("│ Allow …, "• Calling …").
const APPROVAL_QUESTION_RE = /^[\s│┃║|•◦›❯>*-]*Allow\s+(.+?)\s+to run tool\s+["']?([A-Za-z0-9_.-]+)["']?\s*\?/i;
// Ordinary MCP servers name themselves in the actor: "the <server> MCP server".
// Case-insensitive so it agrees with APPROVAL_QUESTION_RE, which accepts "Allow".
const MCP_SERVER_ACTOR_RE = /^the (\S+) MCP server$/i;
// The unnamed connector actor.
const APP_FALLBACK_ACTOR = 'this app';
// "Calling <qualified>" — a DOTTED token ("server.tool"), as Codex always renders
// it. The "({...})" argument list is optional (and absent in current builds), but
// the dot is not: a bare "Calling foo" is prose, not an MCP approval signal.
const CALLING_ECHO_RE = /\bCalling\s+([A-Za-z0-9_-]+\.[A-Za-z0-9_.-]+)/i;

// 'Allow <actor> to run tool "<tool>"?' → { actorKind, actor, tool } | null
//   actorKind: 'mcp_server' when actor matches MCP_SERVER_ACTOR_RE (the server
//              name is that capture),
//              'app_fallback' when actor === 'this app',
//              'connector' otherwise (any non-empty text).
function parseApprovalQuestion(line) {
  const match = String(line || '').match(APPROVAL_QUESTION_RE);
  if (!match) return null;
  const actor = match[1].trim();
  const tool = match[2];
  if (!actor || !tool) return null;
  const actorKind = MCP_SERVER_ACTOR_RE.test(actor)
    ? 'mcp_server'
    : (actor.toLowerCase() === APP_FALLBACK_ACTOR ? 'app_fallback' : 'connector');
  return { actorKind, actor, tool };
}

// 'Calling <qualified>' with or without a following '(' → { qualified } | null
//   qualified = the dotted token after "Calling " ([A-Za-z0-9_-]+\.[A-Za-z0-9_.-]+),
//   e.g. 'codex_apps.google_drive.update_file'. A dotless "Calling foo" is null.
function parseCallingEcho(line) {
  const match = String(line || '').match(CALLING_ECHO_RE);
  if (!match) return null;
  return { qualified: match[1] };
}

// The server for a question whose actor does not name it: the connector/app
// server is `codex_apps`, but a "Calling" echo above the prompt can still spell
// out the qualified name — 'codex_apps.google_drive.update_file' with tool
// 'google_drive.update_file' → 'codex_apps'.
function serverForQuestion(question, rows) {
  if (question.actorKind === 'mcp_server') {
    const named = MCP_SERVER_ACTOR_RE.exec(question.actor);
    if (named) return named[1];
  }
  const suffix = `.${question.tool}`;
  for (let i = rows.length - 1; i >= 0; i--) {
    const echo = parseCallingEcho(rows[i]);
    if (!echo) continue;
    if (echo.qualified.length > suffix.length && echo.qualified.endsWith(suffix)) {
      return echo.qualified.slice(0, -suffix.length);
    }
  }
  return CODEX_APPS_SERVER;
}

// Scan bottom-up (the live prompt is at the end of the viewport). Prefer the
// explicit question — its quoted tool name is authoritative — and fall back to
// the "Calling <qualified>" echo Codex prints just above the approval widget.
//
// Returns { server, tool, questionIdx, actorKind } | null. `actorKind` is null
// on the echo-only path (there is no question actor to classify).
function extractMcpServerTool(lines) {
  const rows = Array.isArray(lines) ? lines : [];

  for (let i = rows.length - 1; i >= 0; i--) {
    const question = parseApprovalQuestion(rows[i]);
    if (!question) continue;
    return {
      server: serverForQuestion(question, rows),
      tool: question.tool,
      questionIdx: i,
      actorKind: question.actorKind,
    };
  }

  for (let i = rows.length - 1; i >= 0; i--) {
    const echo = parseCallingEcho(rows[i]);
    if (!echo) continue;
    // Split at the FIRST dot: 'codex_apps.google_drive.update_file' is server
    // 'codex_apps' + tool 'google_drive.update_file' (a greedy split at the last
    // dot silently truncated the tool to 'update_file').
    const dot = echo.qualified.indexOf('.');
    if (dot <= 0) continue;
    return {
      server: echo.qualified.slice(0, dot),
      tool: echo.qualified.slice(dot + 1),
      questionIdx: -1,
      actorKind: null,
    };
  }

  return null;
}

module.exports = {
  CODEX_APPS_SERVER,
  parseApprovalQuestion,
  parseCallingEcho,
  extractMcpServerTool,
};
