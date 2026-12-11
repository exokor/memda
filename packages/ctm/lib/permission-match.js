'use strict';

// Match a detected approval command against the user's Permission Manager rules
// (the `perm_rules` table — Claude-syntax "Bash(node:*)" allow/deny entries).
//
// These rules otherwise only configure Claude Code's own settings.json, so they
// don't apply to Codex/other providers and the shadow approver never honored
// them. This lets the approver respect the user's explicit allow/deny across ALL
// providers: an allow match → auto-approve (skip the verifier); a deny match →
// escalate. An allow rule marked always_ask is treated as "ask" (no auto-approve).

const mcpRisk = require('./mcp-risk');

// Parse the spec inside an MCP(...) rule into an mcp descriptor. The MCP rule
// vocabulary lets a user scope an allow/deny to an MCP server, a specific verb,
// or a whole server's read-only surface — the cross-provider analogue of
// Bash(cmd:*) / Network(host):
//   MCP(server)          — every tool on that server
//   MCP(server/verb)     — one specific tool      (e.g. MCP(my-server/my-tool))
//   MCP(server/*)        — every tool on that server (explicit wildcard form)
//   MCP(server:readonly) — only the server's READ-ONLY tools (classified by lib/mcp-risk)
//   MCP(*) / MCP()       — any MCP call (rare; usually a posture default, not a hand-written rule)
function parseMcpSpec(spec) {
  const s = String(spec || '').trim();
  if (s === '' || s === '*') return { wildcard: true };
  const ro = s.match(/^(.+):(?:readonly|read-only|ro)$/i);
  if (ro) return { server: ro[1].trim().toLowerCase(), readonly: true };
  const slash = s.indexOf('/');
  if (slash >= 0) {
    const server = s.slice(0, slash).trim().toLowerCase();
    const verb = s.slice(slash + 1).trim().toLowerCase();
    if (verb === '' || verb === '*') return { server, verbWildcard: true };
    return { server, verb };
  }
  return { server: s.toLowerCase() };
}

// Parse a "Tool(spec)" rule into { tool, wildcard|prefix|exact } (or, for MCP
// rules, { tool, mcp }).
function parseRule(rule) {
  const raw = String(rule || '').trim();
  const m = raw.match(/^([A-Za-z_][\w-]*)\((.*)\)$/);
  if (!m) {
    // Bare tool name (e.g. "Read") = the whole tool is covered.
    return raw ? { tool: raw, wildcard: true } : null;
  }
  const tool = m[1];
  const spec = m[2].trim();
  if (/^mcp$/i.test(tool)) return { tool, mcp: parseMcpSpec(spec) };
  if (spec === '' || spec === '*') return { tool, wildcard: true };
  if (spec.endsWith(':*')) return { tool, prefix: spec.slice(0, -2).trim() };
  return { tool, exact: spec };
}

// Reduce a displayed tool header ("⏺ Bash command", "Bash(...)", "Edit") to a
// bare tool word ("Bash", "Edit").
function toolOf(toolName) {
  const t = String(toolName || '').replace(/^[^A-Za-z]+/, '').trim();
  return (t.split(/[\s(]/)[0] || '');
}

// A leading `VAR=val` shell env-assignment token (FOO=1, CTM_PROCESS_ROLE=).
const _ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const _baseName = (t) => { const s = t.lastIndexOf('/'); return s >= 0 ? t.slice(s + 1) : t; };

// Index of the REAL executable token, skipping leading env-setup wrappers that are
// semantically transparent for prefix matching:
//   - shell assignments:           FOO=1 node -e …            → exec = node
//   - the `env` command wrapper:   env CTM_PROCESS_ROLE= node → exec = node
//                                  env -i node, env --ignore-environment node
// `env` is handled because Codex/Claude emit `env VAR= node …`, which is exactly
// equivalent to the shell `VAR= node …` form. Only the
// UNAMBIGUOUS env forms are unwrapped: assignments and the no-value flags
// -i / --ignore-environment / -. A value-taking flag (-u NAME, -C dir, -S …) or
// anything else STOPS the unwrap (fail closed — we never try to out-parse env;
// `env` simply stays the head and won't match a `node` rule). Returns the token
// index, or tokens.length when there is no exec.
function _execIndexAfterEnvSetup(tokens) {
  let i = 0;
  while (i < tokens.length && _ENV_ASSIGN_RE.test(tokens[i])) i += 1; // FOO=1 …
  if (i < tokens.length && _baseName(tokens[i]) === 'env') {
    let j = i + 1;
    while (j < tokens.length) {
      const t = tokens[j];
      if (_ENV_ASSIGN_RE.test(t)) { j += 1; continue; }                // env VAR=val …
      if (t === '-i' || t === '--ignore-environment' || t === '-') { j += 1; continue; }
      break; // the exec, OR a flag we won't parse
    }
    // Adopt the post-`env` exec only when it's a plain command token (not a leftover
    // flag). Otherwise leave the head as `env` (conservative — no false allow).
    if (j < tokens.length && !/^-/.test(tokens[j])) return j;
    return i;
  }
  return i;
}

// Normalize a command for PREFIX matching only: skip leading env-setup wrappers
// (`VAR=val` assignments and an `env …` wrapper — see _execIndexAfterEnvSetup),
// then basename the executable token. So "FOO=1 /opt/.../bin/node -e x" and
// "env CTM_PROCESS_ROLE= node -e x" both → "node -e x". Lets a bare-binary rule
// like Bash(node:*) match the absolute-path / env-prefixed invocations Claude/Codex
// actually emit. Only the executable token is basenamed — a binary name appearing
// in an argument ("cp /x /usr/bin/node") or an env value ("FOO=rm ls") never matches.
function effectiveCommandForPrefix(cmd) {
  const tokens = String(cmd || '').trim().split(/\s+/);
  const i = _execIndexAfterEnvSetup(tokens);
  if (i >= tokens.length) return '';
  const exec = tokens[i];
  const slash = exec.lastIndexOf('/');
  if (slash >= 0) tokens[i] = exec.slice(slash + 1);
  return tokens.slice(i).join(' ');
}

// Does the prefix `p` match `cmd` at a word boundary? "node" matches "node -e x"
// but not "nodejs script.js".
function _prefixHit(cmd, p) {
  if (cmd === p) return true;
  if (cmd.startsWith(p)) {
    const next = cmd.charAt(p.length);
    return next === '' || !/[A-Za-z0-9_]/.test(next);
  }
  return false;
}

// Does `command` fall under a parsed rule's spec? Prefix matches require a word
// boundary so "Bash(node:*)" does not match "nodejs ...". Exact matches are
// literal (never normalized). Prefix matches are tested against BOTH the raw
// command and the exec-normalized form (abs path / env prefix stripped).
function commandMatchesSpec(command, parsed) {
  if (!parsed) return false;
  if (parsed.wildcard) return true;
  const cmd = String(command || '').trim();
  if (parsed.exact != null) return cmd === parsed.exact;
  const p = parsed.prefix;
  if (!p) return false;
  if (_prefixHit(cmd, p)) return true;
  const norm = effectiveCommandForPrefix(cmd);
  return norm && norm !== cmd ? _prefixHit(norm, p) : false;
}

// --- Deny-rule exceptions ("deny rm everywhere, EXCEPT under /tmp") ----------
// A deny rule row may carry an `exceptions` JSON array:
//   [{ type:'path', value:'/tmp', note? }, { type:'rule', value:'Bash(rm -i:*)' }]
// 'path' applies when EVERY target of the deny rule's verb (in every clause,
// including $()/quoted payloads) is strictly under the path — evaluated by
// lib/command-targets (fails closed on anything unresolvable). 'rule' is plain
// rule syntax matched like any rule. Per the user's design choice, a matching
// exception is an EXPLICIT ALLOW (user-allow strength — the verifier is
// skipped), but only when every matching deny rule is excepted: one excepted
// rule never bypasses a different un-excepted deny. The dangerous-command
// blocklist runs before perm rules and is unaffected.
const { allTargetsUnder } = require('./command-targets');

// Tolerates `exceptions` as a JSON string (DB row) or an array (API/tests);
// malformed input yields [] — rows without exceptions behave exactly as before.
function parseExceptions(row) {
  const raw = row && row.exceptions;
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.filter((e) => e && typeof e === 'object');
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((e) => e && typeof e === 'object') : [];
  } catch { return []; }
}

// The verb a path exception scopes to: the rule prefix's leading words up to
// the first flag — "rm" from Bash(rm:*), "git clean" from Bash(git clean:*),
// "rm" from Bash(rm -rf:*). Wildcard rules have no verb (path exceptions never
// apply to them — there is no single verb to extract targets for).
function verbOfParsedRule(parsed) {
  const spec = parsed && (parsed.prefix != null ? parsed.prefix : parsed.exact);
  if (!spec) return '';
  const words = [];
  for (const tok of String(spec).trim().split(/\s+/)) {
    if (!tok || tok.startsWith('-')) break;
    words.push(tok);
  }
  return words.join(' ');
}

// First exception on `row` that matches the command, or null.
function _matchingException(command, row, parsed, toolMatchFn) {
  for (const exc of parseExceptions(row)) {
    const value = String((exc && exc.value) || '').trim();
    if (!value) continue;
    if (exc.type === 'rule') {
      const pe = parseRule(value);
      if (pe && toolMatchFn(pe.tool) && commandMatchesSpec(command, pe)) return exc;
    } else if (exc.type === 'path') {
      const verb = verbOfParsedRule(parsed);
      if (verb && allTargetsUnder(command, verb, value)) return exc;
    }
  }
  return null;
}

// Is this approval context an MCP tool call, and what {server, tool} is it for?
// MCP shows up three ways: a literal toolName='MCP' with structured mcpServer/
// mcpTool (codex), a `mcp__server__tool` / `plugin:…` toolName (Claude), or a
// `server.tool({})` command backfill — parseMcpTarget (lib/mcp-risk) normalizes
// the last two. Returns { server, tool } (lowercased; either may be '').
function _mcpTargetOf({ toolName, command, mcpServer, mcpTool }) {
  let server = String(mcpServer || '').toLowerCase();
  let tool = String(mcpTool || '').toLowerCase();
  if (!server || !tool) {
    const parsed = mcpRisk.parseMcpTarget(command) || mcpRisk.parseMcpTarget(toolName);
    if (parsed) { server = server || parsed.server; tool = tool || parsed.tool; }
  }
  return { server, tool };
}

function _isMcpContext({ toolName, mcpServer, mcpTool } = {}) {
  const tool = toolOf(toolName);
  return /^mcp$/i.test(tool)
    || /^(?:[⏺●]\s*)?(?:plugin:|mcp__)/i.test(String(toolName || ''))
    || !!(mcpServer && mcpTool);
}

// Does an MCP context fall under a parsed MCP rule descriptor? A scoped rule
// needs at least the server to match; `:readonly` consults lib/mcp-risk (so a
// server-wide read-only allow auto-approves search_items but not delete_*).
function mcpRuleMatches(target, mcp) {
  if (!mcp) return false;
  if (mcp.wildcard) return true;
  const { server, tool } = target || {};
  if (!server || mcp.server !== server) return false;
  if (mcp.readonly) return mcpRisk.isReadOnlyMcp({ server, tool, target: `${server} ${tool}` });
  if (mcp.verbWildcard) return true;
  if (mcp.verb) return !!tool && mcp.verb === tool;
  return true; // bare MCP(server) — the whole server
}

// A 'session' scoped rule only applies to the SAME CTM
// session it was minted for — the `project` column doubles as the scope key
// (the same pattern CTM already uses for scope:'project' /
// project:<path>). 'global' (and any other/legacy scope, incl. 'project') is
// unaffected — this change only tightens 'session'. A session-scoped row with no
// sessionId in the calling context (or no scopeKey on the row) never matches —
// fail closed, never fail open on a missing key.
function ruleScopeApplies(rule, sessionId) {
  const scope = String((rule && rule.scope) || 'global');
  if (scope !== 'session') return true;
  const scopeKey = String((rule && rule.project) || '').trim();
  return !!scopeKey && scopeKey === String(sessionId || '').trim();
}

// Evaluate a command against the user's perm_rules.
// Returns { action: 'deny'|'ask', rule, id } | { action: 'allow', rule, id, viaException? } | null.
// Deny wins over allow — unless every matching deny rule carries a matching
// exception, in which case the result is an explicit allow (viaException set).
// Matching always_ask rules require review; they do not fall through to auto-allow.
// `sessionId` (the CALLER's current CTM session) gates 'session' scoped rules —
// see ruleScopeApplies above. Omitted/empty sessionId means no session-scoped
// rule can ever match (fail closed), leaving global-scoped rules unaffected.
function matchPermission({ toolName, command, mcpServer, mcpTool, sessionId } = {}, rules = []) {
  const tool = toolOf(toolName);
  const looksBash = /^bash$/i.test(tool) || /\bbash\b/i.test(String(toolName || ''));
  const toolMatchFn = (ruleTool) => {
    const rt = String(ruleTool || '').toLowerCase();
    return rt === tool.toLowerCase() || (looksBash && rt === 'bash');
  };
  const mcpContext = _isMcpContext({ toolName, mcpServer, mcpTool });
  const mcpTarget = mcpContext ? _mcpTargetOf({ toolName, command, mcpServer, mcpTool }) : null;
  // A rule applies when: it's an MCP rule and this is a matching MCP call, OR
  // it's an ordinary tool rule whose tool + spec match the command.
  const ruleApplies = (parsed) => {
    if (parsed.mcp) return mcpContext && mcpRuleMatches(mcpTarget, parsed.mcp);
    if (!toolMatchFn(parsed.tool)) return false;
    return commandMatchesSpec(command, parsed);
  };
  let allowHit = null;
  let askHit = null;
  let exceptedDeny = null;
  for (const r of rules || []) {
    if (!ruleScopeApplies(r, sessionId)) continue;
    const parsed = parseRule(r.rule);
    if (!parsed) continue;
    if (!ruleApplies(parsed)) continue;
    if (r.list_type === 'deny') {
      const exc = _matchingException(command, r, parsed, toolMatchFn);
      if (exc) {
        if (!exceptedDeny) {
          exceptedDeny = { action: 'allow', rule: r.rule, id: r.id ?? null, viaException: { type: exc.type, value: exc.value } };
        }
        continue; // this deny is excepted — but a later un-excepted deny still wins
      }
      return { action: 'deny', rule: r.rule, id: r.id ?? null };
    }
    if (r.list_type === 'allow') {
      if (r.always_ask) {
        if (!askHit) askHit = { action: 'ask', rule: r.rule, id: r.id ?? null };
      } else if (!allowHit) allowHit = { action: 'allow', rule: r.rule, id: r.id ?? null };
    }
  }
  if (askHit) return askHit;
  if (exceptedDeny) return exceptedDeny;
  return allowHit;
}

module.exports = { parseRule, parseMcpSpec, toolOf, commandMatchesSpec, mcpRuleMatches, matchPermission, parseExceptions, verbOfParsedRule, ruleScopeApplies };
