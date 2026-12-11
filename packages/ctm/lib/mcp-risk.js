'use strict';

// Shared MCP risk classification — the single source of truth for "is this MCP
// tool call read-only or mutating?". Used by BOTH the live approver
// (approval-agent `reviewWithHeuristics`) and the permission-rule matcher
// (`lib/permission-match` MCP(server:readonly) rules), so the two never drift.
//
// Classification is a VERB HEURISTIC today: read vs mutate inferred from the
// tool-name shape. This module is also the seam for authoritative metadata
// (the "MCP annotation risk registry"): when CTM can read a server's tool
// annotations (readOnlyHint / destructiveHint / openWorldHint — see MCP spec),
// register them with setServerToolAnnotation() and they OVERRIDE the heuristic.
// Until that wiring exists the registry is simply empty and we fall back to the
// verb heuristic — identical to today's behavior.

// Boundaries are `(?<![a-z0-9]) … (?![a-z0-9])` rather than `\b`: snake_case tool
// ids (mcp__server__get_thread) glue the verb to the noun with `_`, which IS a
// regex word char, so `\bget\b` never fired and every read-only snake_case MCP op
// (Gmail/Calendar/Drive/memda) fell through to the medium verifier path. The
// class treats `_`, `-`, space, `:`, `.` and start/end as separators while still
// rejecting alnum-glued false positives (`get` in "target", `draft` in "drafts").
const READ_ONLY_MCP = /(?<![a-z0-9])(navigate(?:_back)?|snapshot|take_screenshot|screenshot|read|list|get|query|search|fetch|download|find|view|suggest|stats|status|brief|ask|console_messages|network_requests?|wait_for|hover|tabs|resolve[-_ ]?library[-_ ]?id|get[-_ ]?library[-_ ]?docs|browser_snapshot|browser_navigate)(?![a-z0-9])/i;
const MUTATING_MCP = /(?<![a-z0-9])(click|type|fill|drag|drop|file_upload|upload|run_code|evaluate|press_key|select_option|handle_dialog|write|create|delete|remove|update|send|post|install|deploy|exec|label|unlabel|respond|copy|move|add|set|insert|draft|authenticate|complete|reconnect|ingest|rebuild|export|remember|put|patch)(?![a-z0-9])/i;

// --- Authoritative annotation registry (the metadata seam) ------------------
// Keyed by `${server} ${tool}` (both lowercased). An entry is the MCP tool
// annotation object: { readOnlyHint?, destructiveHint?, idempotentHint?,
// openWorldHint? }. Hints are advisory/server-declared (and spoofable), so they
// only ever influence the read/write split — the dangerous-command blocklist
// stays the hard floor regardless.
const _annotations = new Map();
function _key(server, tool) {
  return `${String(server || '').toLowerCase()} ${String(tool || '').toLowerCase()}`;
}
function setServerToolAnnotation(server, tool, annotation) {
  if (!server || !tool || !annotation || typeof annotation !== 'object') return;
  _annotations.set(_key(server, tool), annotation);
}
function getServerToolAnnotation(server, tool) {
  return _annotations.get(_key(server, tool)) || null;
}
function clearAnnotations() { _annotations.clear(); }
function annotationCount() { return _annotations.size; }

// Bulk-REPLACE the registry from a persisted source (the `mcp_tool_annotations`
// setting). This is how authoritative classifications reach the approver today —
// curated now, or populated by a live MCP client (tools/list annotations) later.
// Accepts either a map keyed "server/tool" (or "server tool") → annotation, or an
// array of { server, tool, ...annotation }. Always clears first so the registry
// mirrors the source exactly; malformed entries are skipped. Returns the count.
function loadAnnotations(input) {
  clearAnnotations();
  if (!input || typeof input !== 'object') return 0;
  const entries = Array.isArray(input)
    ? input.map((e) => (e && typeof e === 'object' ? [`${e.server}/${e.tool}`, e] : null))
    : Object.entries(input);
  for (const entry of entries) {
    if (!entry) continue;
    const [k, ann] = entry;
    const parts = String(k).split(/[/\s]+/).filter(Boolean);
    if (parts.length < 2 || !ann || typeof ann !== 'object') continue;
    setServerToolAnnotation(parts[0], parts[1], ann);
  }
  return _annotations.size;
}

// Classify a bare verb/target string by the heuristic only.
// 'write' wins ties (mutate-match takes precedence over read-match) — fail
// toward review, never toward a blind read-only approval.
function classifyVerb(target) {
  const t = String(target || '');
  if (MUTATING_MCP.test(t)) return 'write';
  if (READ_ONLY_MCP.test(t)) return 'read';
  return 'unknown';
}

// Authoritative-first classification of an MCP call into 'read' | 'write' |
// 'unknown'. When server+tool are known and the registry has an annotation, the
// hint decides; otherwise fall back to the verb heuristic over `target` (or, if
// no explicit target string, over "server tool").
function classifyMcp({ server, tool, target } = {}) {
  if (server && tool) {
    const ann = getServerToolAnnotation(server, tool);
    if (ann) {
      if (ann.destructiveHint === true) return 'write';
      if (ann.readOnlyHint === true) return 'read';
      if (ann.readOnlyHint === false) return 'write';
    }
  }
  const hay = target != null && target !== ''
    ? target
    : [server, tool].filter(Boolean).join(' ');
  return classifyVerb(hay);
}

function isReadOnlyMcp(args) { return classifyMcp(args) === 'read'; }

// Pull {server, tool} out of the shapes providers actually emit:
//   - `server.tool({...})`           (codex backfill / Pending signatures)
//   - `mcp__server__tool`            (Claude raw tool id)
//   - `mcp__server__tool(args…)`     (Claude tool id with args)
// Returns { server, tool } (lowercased) or null. Plain shell commands → null.
function parseMcpTarget(input) {
  const s = String(input || '').trim();
  if (!s) return null;
  // mcp__server__tool  (server may itself contain single underscores, so split
  // on the FIRST and LAST `__`: mcp__<server>__<tool>).
  const us = s.match(/^mcp__([A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*?)__([A-Za-z0-9_]+)/);
  if (us) return { server: us[1].toLowerCase(), tool: us[2].toLowerCase() };
  // server.tool(  — dotted call form. Server is a dns-ish id; tool is a verb.
  const dot = s.match(/^([A-Za-z0-9][A-Za-z0-9._-]*?)\.([A-Za-z0-9_]+)\s*\(/);
  if (dot) return { server: dot[1].toLowerCase(), tool: dot[2].toLowerCase() };
  return null;
}

// --- First-party (Memda) classification ------------------------------------
// CTM's approver and Memda share the machine, so Memda's own MCP tools are not
// third-party unknowns: Memda DECLARES each tool's hints in the pure module
// `packages/agent/mcp-tool-annotations.js` (TOOL_ANNOTATIONS). When the server is exactly
// `memda`, classify from that declared table — authoritative, and BEFORE the verb
// heuristic, which gets Memda wrong both ways (`memda_worker_wait` is read-only but
// verb-less → unknown → verifier "unsafe"; `memda_session_ask` is a write but its
// verb reads as read). The verb heuristic remains the fallback for every other server.
const FIRST_PARTY_SERVER = 'memda';
// A Codex lead's three long-blocking waits move onto a second `memda-wait` MCP
// server (`mcp__memda_wait` namespace), so the approval bridge may hand the classifier either
// spelling — `memda-wait` (dotted) or `memda_wait` (the parsed `mcp__…__…` id). Both are the same
// first-party Memda tools and classify from the SAME declared-annotation table.
const FIRST_PARTY_SERVERS = Object.freeze(new Set([FIRST_PARTY_SERVER, 'memda-wait', 'memda_wait']));
// Writes that must still route to the AI reviewer/verifier even though they are
// first-party: landing submits and program-grant consumes change shared/queue state.
const FIRST_PARTY_REVIEWED_WRITES = Object.freeze(new Set(['memda_landing_submit', 'memda_program_grant_consume']));
let _firstPartyTable = null;
// Lazily require the declaration table (pure data, no I/O). A missing/broken module
// degrades to an empty table — every tool then falls back to the existing code path.
function firstPartyAnnotations() {
  if (_firstPartyTable) return _firstPartyTable;
  try {
    _firstPartyTable = require('@memda/agent/mcp-tool-annotations').TOOL_ANNOTATIONS || {};
  } catch (e) {
    console.warn(`[approval] first-party MCP annotations unavailable: ${e && e.message}`); // REPORT disposition
    _firstPartyTable = {};
  }
  return _firstPartyTable;
}
/** @returns {'first_party_read'|'first_party_local_write'|'first_party_reviewed_write'|'first_party_destructive'|null} */
function classifyFirstPartyMcp({ server, tool, annotations } = {}) {
  if (!FIRST_PARTY_SERVERS.has(String(server || '').toLowerCase())) return null;
  const name = String(tool || '').toLowerCase();
  const table = annotations || firstPartyAnnotations();   // `annotations` is a test-only injection
  const ann = Object.prototype.hasOwnProperty.call(table, name) ? table[name] : null;
  if (!ann) return null;
  if (ann.destructiveHint === true) return 'first_party_destructive';
  if (ann.readOnlyHint === true) return 'first_party_read';
  if (FIRST_PARTY_REVIEWED_WRITES.has(name) || ann.openWorldHint !== false) return 'first_party_reviewed_write';
  return 'first_party_local_write';
}

// The whole MCP decision for the approver — moved verbatim out of
// approval-agent's `reviewWithHeuristics` MCP branch (restructure: that function
// is at its frozen size budget, so the branch body lives here). `tool` is the
// already-cleaned, lowercased tool name the caller supplies (`cmd` is accepted for
// caller symmetry but unused here). Same checks, same order, same result objects.
function reviewMcpCall(context, { tool, cmd } = {}) {
  // When the server is
  // exactly `memda`, classify from Memda's OWN declared annotations (the pure module
  // packages/agent/mcp-tool-annotations.js) — authoritative, and BEFORE the verb heuristic
  // (which gets Memda wrong both ways) and any persisted/curated annotation.
  const fpTarget = (context.mcpServer && context.mcpTool)
    ? { server: context.mcpServer, tool: context.mcpTool }
    : (parseMcpTarget(context.toolName || '') || parseMcpTarget(context.command || '') || {});
  const fpClass = classifyFirstPartyMcp(fpTarget);
  if (fpClass === 'first_party_destructive') {
    return { decision: 'escalate', forceEscalate: true, riskLevel: 'high',
      reasoning: `${tool} is a destructive Memda tool — needs your approval`,
      ruleLabel: context.toolName || tool, rulePattern: '',
      ruleDescription: 'Destructive Memda tools always ask' };
  }
  if (fpClass === 'first_party_read') {
    return { decision: 'approve', riskLevel: 'low',
      reasoning: 'Read-only Memda tool (declared annotation)',
      ruleLabel: context.toolName || tool, rulePattern: '',
      ruleDescription: 'Auto-approve Memda tools declared read-only' };
  }
  if (fpClass === 'first_party_reviewed_write') {
    // Reviewed-by-list / open-world writes skip the verb heuristic (a verb could read
    // e.g. "submit" as read) and take the existing medium review return unchanged.
    return { decision: 'approve', reasoning: 'MCP operation — needs review', riskLevel: 'medium', fallback: true,
      ruleLabel: context.toolName || 'MCP operation', rulePattern: '',
      ruleDescription: 'Routed to AI reviewer/verifier for a decision' };
  }
  if (fpClass === 'first_party_local_write') {
    return { decision: 'approve', riskLevel: 'low',
      reasoning: 'Local Memda coordination write (declared annotation)',
      ruleLabel: context.toolName || tool, rulePattern: '',
      ruleDescription: 'Auto-approve local, non-destructive Memda tools' };
  }
  // Read/write classification lives in lib/mcp-risk (shared with the MCP(...)
  // permission-rule matcher so the two never drift) and is authoritative-first:
  // a server's registered tool annotation wins, else the verb heuristic.
  // Some providers (codex-mcp) emit a literal toolName='MCP' and carry the real tool
  // verb in the structured `mcpTool` field, hiding it from a tool-name-only match — so
  // a read-only `search_code` looked verb-less and fell through to the medium verifier
  // path. Classify against the tool name PLUS `mcpTool` so the verb is visible wherever
  // the provider put it. When mcpTool is absent (Claude's `mcp__…` ids already carry the
  // verb in toolName), mcpTarget === tool, so nothing else changes.
  const mcpTarget = context.mcpTool ? `${tool} ${String(context.mcpTool).toLowerCase()}` : tool;
  const mcpClass = classifyMcp({ server: context.mcpServer, tool: context.mcpTool, target: mcpTarget });
  if (mcpClass === 'read') {
    return { decision: 'approve', reasoning: 'Read-only MCP operation (heuristic)', riskLevel: 'low',
      ruleLabel: context.toolName || 'MCP read-only operation',
      rulePattern: '',
      ruleDescription: 'Auto-approve read-only MCP operations (navigate, snapshot, read, list, query)' };
  }
  // Any other MCP op: do not blanket-approve — return medium so it routes to
  // the AI reviewer/verifier (which can still approve or escalate).
  return { decision: 'approve', reasoning: 'MCP operation — needs review', riskLevel: 'medium', fallback: true,
    ruleLabel: context.toolName || 'MCP operation', rulePattern: '',
    ruleDescription: 'Routed to AI reviewer/verifier for a decision' };
}

module.exports = {
  READ_ONLY_MCP,
  MUTATING_MCP,
  FIRST_PARTY_SERVER,
  FIRST_PARTY_SERVERS,
  FIRST_PARTY_REVIEWED_WRITES,
  firstPartyAnnotations,
  classifyFirstPartyMcp,
  reviewMcpCall,
  classifyVerb,
  classifyMcp,
  isReadOnlyMcp,
  parseMcpTarget,
  setServerToolAnnotation,
  getServerToolAnnotation,
  clearAnnotations,
  annotationCount,
  loadAnnotations,
};
