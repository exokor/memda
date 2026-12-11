'use strict';

// Helpers for the Permission "Needs Review" surface: mask secrets so the review UI
// never re-spills real credentials, group escalation rows by command type so a huge
// pile collapses to a handful of reviewable types, and suggest a narrow allow rule.

const mcpRisk = require('./mcp-risk');

function _maskValue(v, keep = 4) {
  const s = String(v || '');
  if (s.length <= keep + 2) return '••••';
  return s.slice(0, keep) + '••••' + s.slice(-2);
}

// Mask AWS keys, KEY/SECRET/TOKEN/PASSWORD assignments, bearer + common provider
// tokens in any command/context text shown to the client. Best-effort, not crypto.
function maskSecrets(text) {
  let out = String(text || '');
  out = out.replace(/\bAKIA[0-9A-Z]{12,}\b/g, (m) => m.slice(0, 4) + '••••' + m.slice(-2));
  out = out.replace(
    /\b([A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API[_-]?KEY|ACCESS[_-]?KEY|PRIVATE[_-]?KEY|CREDENTIAL)[A-Za-z0-9_]*)(\s*=\s*)(["']?)([^\s"'&;|]{4,})\3/gi,
    (m, name, eq, q, val) => `${name}${eq}${q}${_maskValue(val)}${q}`,
  );
  out = out.replace(/\b(Bearer\s+)([A-Za-z0-9._-]{12,})/gi, (m, p, t) => p + _maskValue(t));
  out = out.replace(
    /\b((?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}|sk-[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g,
    (m) => _maskValue(m, 6),
  );
  return out;
}

// Strip leading shell environment-variable assignments (FOO=bar, including
// secret VALUES) from a command. "AWS_ACCESS_KEY_ID=AKIA… AWS_SECRET_ACCESS_KEY=…
// aws ecr get-login" → { rest: "aws ecr get-login", envNames: ["AWS_ACCESS_KEY_ID",
// "AWS_SECRET_ACCESS_KEY"] }. Without this, the (varying) secret value lands in the
// grouping key and every invocation becomes its own one-off "type".
function stripEnvAssignments(text) {
  const tokens = String(text || '').trim().split(/\s+/).filter(Boolean);
  let i = 0;
  const envNames = [];
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) {
    envNames.push(tokens[i].slice(0, tokens[i].indexOf('=')));
    i += 1;
  }
  return { rest: tokens.slice(i).join(' '), envNames };
}

// The "command head" is the command + its subcommands, up to the first flag or
// normalized-arg placeholder — e.g. "aws eks update-kubeconfig --name cluster-one" and
// "… --name prod" both reduce to "aws eks update-kubeconfig". This is the grouping
// TYPE: arg variations collapse, but distinct operations stay distinct. Leading
// env-credential prefixes are stripped first so they don't fragment the grouping.
// Skip a leading run of `cd <path>` / `echo <arg>` framing token-pairs so the head
// is the operative command, not navigation/logging. Defense-in-depth: new signatures
// are already framing-stripped upstream (approval-agent `_stripFramingPrefix`), but
// OLD escalation rows persisted before that fix still lead with `cd`. Keeps the
// original tokens if framing was the ENTIRE command (a bare `cd x` stays `cd`).
function _stripLeadingFramingTokens(tokens) {
  let i = 0;
  while (i + 1 < tokens.length && (tokens[i] === 'cd' || tokens[i] === 'echo')) i += 2;
  const rest = tokens.slice(i);
  return rest.length ? rest : tokens;
}
function commandHead(text) {
  const s = String(text || '').trim();
  if (!s || s === 'unknown') return '';
  const { rest, envNames } = stripEnvAssignments(s);
  const head = [];
  const tokens = _stripLeadingFramingTokens(rest.split(/\s+/).filter(Boolean));
  for (let idx = 0; idx < tokens.length; idx += 1) {
    const t = tokens[idx];
    if (!t) continue;
    // An output redirect (`>`, `>>`, `2>`, `&>`, `1>>`, glued `>out.txt`) ENDS the
    // head: what follows is a write target, not part of the operation. Otherwise
    // every `echo x > <file>` collapses to the single key ">".
    const rd = t.match(/^((?:\d|&)?>>?)(.*)$/);
    if (rd) {
      if (head.length) break;
      const verb = rd[1].endsWith('>>') ? 'append' : 'write';
      const target = rd[2] || tokens[idx + 1] || '';
      return (verb + ' ' + target).trim();
    }
    if (t.startsWith('-')) break;                 // flag
    if (/^[<{[(].*[>}\])]$/.test(t)) break;       // <arg>/<path>/<num> placeholder
    if (/[/@:=]/.test(t) && head.length >= 1) break; // a path/url/image arg after the verb
    head.push(t);
    if (head.length >= 4) break;
  }
  if (head.length) return head.join(' ').trim();
  // The command was nothing but env assignments — group by the sorted var NAMES so
  // distinct secret VALUES still collapse into one reviewable type.
  if (envNames.length) return 'env ' + envNames.slice().sort().join(' ');
  return '';
}

// Display title for a group: prefer the command with any leading env-credential
// prefix stripped so the row reads "aws ecr get-login", not the masked secret.
function cleanTitle(text) {
  const raw = String(text || '').trim();
  if (!raw || raw === 'Bash command') return '';
  let rest = stripEnvAssignments(raw).rest || raw;
  // Generalize the volatile per-call argument payload so a grouped escalation reads as
  // a reusable CATEGORY ("…Gmail__get_thread"), not a one-off pinned to a single
  // threadId. The grouping KEY already collapses these — this keeps the DISPLAYED title
  // consistent with the group instead of showing one row's concrete args. Only a
  // trailing JSON-ish object blob (`{"threadId":"…"}`, optionally wrapped in `(…)`) is
  // dropped, so plain Bash titles like `git commit -m "msg"` are left intact.
  rest = rest.replace(/\s*\(?\{[\s\S]*\}\)?\s*$/, (m) => (/[:"]/.test(m) ? '' : m)).trim() || rest;
  // Mask bare UUIDs that survive elsewhere in the title (e.g. positional ids).
  rest = rest.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>');
  return rest;
}

// Legacy escalation rows stored the REASON as their summary ("Blocklist: rm
// targeting / or ~", "Denied: Bash(rm:*)") and often a contaminated signature
// (glued widget text), so identical commands split into duplicate groups all
// titled with the reason. Detect those rows and derive title/key from the
// captured context instead.
function isLabelSummary(summary) {
  return /^\s*(?:⚠️?\s*)?(Blocklist|Denied):/i.test(String(summary || ''));
}

// Best-effort operative-command line from a row's full_context: skip tool-name
// header lines, return the first non-empty line (the command renders before
// any description/widget noise in captured contexts).
function titleFromContext(fullContext) {
  for (const raw of String(fullContext || '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (/^(?:⏺\s*)?(bash command|bash|command|edit|write|read)$/i.test(line)) continue;
    return line.slice(0, 160);
  }
  return '';
}

// The group key ONE row would fall under: label-summary (legacy) rows prefer the
// keyFn's context-derived signature over the stored one (so duplicates with
// divergent signatures merge), else the stored signature, else keyFn, else
// summary/tool, collapsed through commandHead(). Exported so a caller with an
// escalation-shaped row OUTSIDE the pending list (e.g. a hook park raising its
// card before the row is ever read back) can compute, up front, the SAME key
// this row will end up grouped under here — e.g. for a deep-link groupKey.
function groupKeyForRow(row, keyFn) {
  const labelRow = isLabelSummary(row && row.command_summary);
  const base = String(
    (labelRow && keyFn ? keyFn(row) : '')
    || (row && row.command_signature)
    || (keyFn ? keyFn(row) : '')
    || (row && row.command_summary)
    || (row && row.tool_name)
    || ''
  ).trim();
  return commandHead(base) || base || 'unknown';
}

// Group escalation rows (db approval_decisions where decision='escalated') by
// command type. keyFn(row) -> a stable grouping signature; defaults to the row's
// command_signature, falling back to summary/tool. Returns groups sorted lastSeen↓.
function groupEscalations(rows, keyFn) {
  const groups = new Map();
  for (const row of (Array.isArray(rows) ? rows : [])) {
    const labelRow = isLabelSummary(row.command_summary);
    const key = groupKeyForRow(row, keyFn);
    let g = groups.get(key);
    if (!g) {
      const summaryTitle = labelRow ? (titleFromContext(row.full_context) || cleanTitle(row.command_summary)) : cleanTitle(row.command_summary);
      g = {
        key,
        title: summaryTitle || (key && key !== 'unknown' && !key.startsWith('env ') ? key : (row.tool_name || 'command')),
        toolName: row.tool_name || '',
        riskLevel: row.risk_level || 'medium',
        count: 0,
        ids: [],
        sessions: new Set(),
        firstSeen: row.created_at || '',
        lastSeen: row.created_at || '',
        reasoning: row.reasoning || '',
        sampleContext: row.full_context || '',
        sigs: new Set(),
      };
      groups.set(key, g);
    }
    g.count += 1;
    g.ids.push(row.id);
    // Distinct normalized command signatures across the group's rows — used to
    // mint a durable learned allow rule on approve (matched tier-1 by signature).
    if (row.command_signature) g.sigs.add(String(row.command_signature).trim());
    if (row.session_id) g.sessions.add(row.session_id);
    if (row.created_at && (!g.lastSeen || row.created_at > g.lastSeen)) {
      g.lastSeen = row.created_at;
      g.reasoning = row.reasoning || g.reasoning;
      g.sampleContext = row.full_context || g.sampleContext;
    }
    if (row.created_at && (!g.firstSeen || row.created_at < g.firstSeen)) g.firstSeen = row.created_at;
    if (row.risk_level === 'high') g.riskLevel = 'high';
  }
  return Array.from(groups.values())
    .map((g) => ({
      key: g.key,
      title: maskSecrets(g.title),
      toolName: g.toolName,
      riskLevel: g.riskLevel,
      count: g.count,
      ids: g.ids,
      sessionCount: g.sessions.size,
      firstSeen: g.firstSeen,
      lastSeen: g.lastSeen,
      reasoning: g.reasoning,
      sampleCommand: maskSecrets(String(g.sampleContext || '').slice(0, 1200)),
      suggestedRule: suggestAllowRule(g),
      signatures: Array.from(g.sigs).filter(Boolean),
    }))
    .sort((a, b) => String(b.lastSeen || '').localeCompare(String(a.lastSeen || '')));
}

// Suggest a NARROW Claude-syntax allow pattern from a group's signature/title.
// "aws eks update-kubeconfig <arg>" -> "Bash(aws eks update-kubeconfig:*)".
function suggestAllowRule(group) {
  // MCP escalations mint a granular MCP(server/verb) rule (matched by
  // lib/permission-match against the MCP tool) instead of a Bash() rule — so a
  // stranded read like codebase-memory-mcp.search_graph becomes a one-click
  // "allow this verb". Gated on an MCP-shaped tool name so a stray dotted Bash
  // head never mis-mints. parseMcpTarget handles both the `server.tool({})`
  // backfill (codex) and the `mcp__server__tool` id (Claude).
  const toolNameStr = String((group && group.toolName) || '');
  const looksMcp = /^(?:[⏺●]\s*)?(?:plugin:|mcp__|mcp)\b/i.test(toolNameStr) || /\(mcp\)/i.test(toolNameStr);
  const mcpTarget = mcpRisk.parseMcpTarget(String((group && group.key) || ''))
    || mcpRisk.parseMcpTarget(String((group && group.title) || ''));
  if (mcpTarget && mcpTarget.tool
      && (looksMcp || /^mcp__/i.test(String((group && group.key) || '')) || /^mcp__/i.test(String((group && group.title) || '')))) {
    return `MCP(${mcpTarget.server}/${mcpTarget.tool})`;
  }
  const prefix = commandHead(String((group && (group.key || group.title)) || '').trim());
  if (!prefix) return '';
  // Network-access groups mint a per-host Network(<host>) permission rule (matched by
  // lib/permission-match against the Network tool), NOT a Bash() rule.
  const net = prefix.match(/^network\s+([a-z0-9.-]+\.[a-z]{2,})$/i);
  if (net) return `Network(${net[1].toLowerCase().replace(/\.$/, '')})`;
  return `Bash(${prefix}:*)`;
}

// A group the dangerous-command BLOCKLIST escalated. These need a blocklist
// EXCEPTION ("never block" regex) rather than an allow rule — the blocklist runs
// before allow rules in the cascade and is not overridden by them, so a rule
// created here would not stop the escalations.
function isBlocklistGroup(group) {
  return /dangerous-command blocklist/i.test(String((group && group.reasoning) || ''))
    || /^\s*(?:⚠️?\s*)?Blocklist:/i.test(String((group && group.title) || ''));
}

// Suggest a NARROW "never block" exception regex for a blocklist-escalated group:
// anchor on the command verb + the directory of its first absolute/~ path arg, and
// pin to a SINGLE plain clause — the [^|;&$()`"'] class refuses compound commands,
// substitutions, and quoted payloads, so nothing can ride along. Returns '' when no
// verb is derivable. MIRRORS the client copy `escSuggestException` in
// public/index.html — keep the two in sync. Reused by the bulk "Approve all" path so
// it resolves blocklist groups exactly like the per-row "Exception & resolve" button.
//   "rm -f /tmp/fake.js" -> "^rm\\b[^|;&$()`\"']*\\s/tmp/[^|;&$()`\"']*$"
function suggestException(group) {
  const reEsc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const plain = "[^|;&$()`\"']*"; // one clause, no substitution/quoting tricks
  const lines = String((group && group.sampleCommand) || '').split('\n').map((s) => s.trim()).filter(Boolean);
  let cmd = '';
  for (const ln of lines) {
    if (/^(bash command|bash|command|edit|write)$/i.test(ln)) continue;
    cmd = ln; break;
  }
  if (!cmd) cmd = String((group && group.title) || '').replace(/^\s*(?:⚠️?\s*)?Blocklist:\s*/i, '');
  const toks = cmd.split(/\s+/).filter(Boolean);
  const verb = (toks[0] || '').replace(/[^\w./-]/g, '');
  if (!verb) return '';
  const pathArg = toks.slice(1).find((t) => /^['"]?[~/]/.test(t));
  if (pathArg) {
    const p = pathArg.replace(/^['"]|['"]$/g, '');
    const dir = p.slice(0, p.lastIndexOf('/') + 1) || p;
    return `^${reEsc(verb)}\\b${plain}\\s${reEsc(dir)}${plain}$`;
  }
  return `^${reEsc(verb)}\\b${plain}$`;
}

// The row ids a rule/click should persist FROM: everything the batch/group CLEARED —
// truly resolved rows AND expired ones (a row whose prompt/park was already gone —
// nothing was answerable, but the click still taught CTM the command shape, which is
// the entire point of clicking whitelist/block/approve-all). Shared by
// handleResolveEscalations' single-group and approve-all branches so a rule/learned
// signature is never silently dropped just because some of its rows expired.
function clearedRowsForRule(pendingRows, resolvedIds, expiredIds) {
  const clearedIds = (resolvedIds || []).concat(expiredIds || []);
  const clearedIdSet = new Set(clearedIds.map(Number));
  const signatures = (pendingRows || [])
    .filter((row) => clearedIdSet.has(Number(row.id)))
    .map((row) => row.command_signature);
  return { clearedIds, signatures };
}

module.exports = { maskSecrets, groupEscalations, groupKeyForRow, suggestAllowRule, commandHead, isBlocklistGroup, suggestException, isLabelSummary, titleFromContext, clearedRowsForRule };
