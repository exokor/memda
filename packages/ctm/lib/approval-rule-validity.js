'use strict';

// The one risk ordering shared by the deterministic-policy gate. It gains the
// learned/perm rule validators to this same file later; this module is pure —
// node core only, no db, no requires.
const RISK_ORDER = Object.freeze({ low: 0, medium: 1, high: 2, critical: 3 });

// The higher of two risk levels, as one of the four strings. An unknown/absent
// value counts as 'low' (RISK_ORDER has no entry for it), so a rule or heuristic
// that omits risk_level can never raise or hide the other side of the comparison.
function maxRisk(a, b) {
  const ra = RISK_ORDER[a] ?? 0;
  const rb = RISK_ORDER[b] ?? 0;
  return ra >= rb ? (a in RISK_ORDER ? a : 'low') : b;
}

// The egress gates (Network / Artifact) force-escalate with
// "approve once to allow it for the future" — the learned rule that approval
// mints IS the user's grant. This answers "does this rule name the thing it is
// being asked to grant?" (the host or the publish dir), by unescaping the regex
// source and doing a plain substring test. A generic/loose rule ('bash command',
// ':', 'network') names nothing specific and never satisfies it; a rule that
// omits the target (no target, non-string, empty) never satisfies it either.
function ruleNamesGrantTarget(rulePattern, target) {
  if (typeof target !== 'string' || target === '') return false;
  return String(rulePattern || '').replace(/\\(.)/g, '$1').toLowerCase().includes(target.toLowerCase());
}

// A
// learned approval rule is an UNANCHORED case-insensitive regex tested against
// `${toolName} ${command} ${warning}` (approval-agent.js findMatchingRule). A
// rule that names no object — the literal tool header, or a one/two-character
// fragment — therefore matches every prompt of that tool (live rows 311
// 'bash command' and 550 ':' auto-allowed 46k+ commands). This validator is the
// single refusal gate the mint paths (api-prompts `_learnSignatureRules`,
// `POST /api/approval-rules`) and the match path (`findMatchingRule`) share.
//
// The headers findMatchingRule's searchText can begin with (the tool header
// Claude Code renders: 'Bash command', 'Edit', 'Network', …), plus the
// empty-signature forms normalizeCommandSignature returns for a tool with no
// command (the lowercased bare tool name). A probed match against `h` or
// `h + ' '` catches both `<header>` alone and a rule that only pins the header
// then lets anything (including the join space) follow.
const LEARNED_RULE_HEADER_PROBES = Object.freeze([
  'bash command', 'bash', 'edit', 'edit file', 'write', 'read', 'notebookedit',
  'glob', 'grep', 'webfetch', 'network', 'mcp', 'unknown',
]);

// → { ok: true } | { ok: false, code: 'unsafe_regex'|'matches_bare_header'|'too_unspecific', header? }
// isSafeRegex is approval-agent's ReDoS screen, injected so this module stays
// pure (no requires); omitted, only the compile test + specificity checks run.
function validateLearnedPattern(pattern, { isSafeRegex } = {}) {
  if (typeof pattern !== 'string' || pattern.trim() === '') return { ok: false, code: 'too_unspecific' };
  if (typeof isSafeRegex === 'function' && !isSafeRegex(pattern)) return { ok: false, code: 'unsafe_regex' };
  let re;
  try { re = new RegExp(pattern, 'i'); } catch { return { ok: false, code: 'unsafe_regex' }; }
  for (const h of LEARNED_RULE_HEADER_PROBES) {
    if (re.test(h) || re.test(`${h} `)) return { ok: false, code: 'matches_bare_header', header: h };
  }
  // Specificity: the pattern's literal residue. Escape classes (\s \d \w \b …)
  // are structural, not content, so they drop out; other \X unescapes to X; the
  // remaining metacharacters and punctuation carry no identity. What is left is
  // what the rule actually NAMES — under three alphanumerics names nothing.
  const literal = pattern
    .replace(/\\[a-z]/gi, '')
    .replace(/\\(.)/g, '$1')
    .replace(/[()[\]{}?*+|^$.]/g, '')
    .replace(/[^a-z0-9]/gi, '');
  if (literal.length < 3) return { ok: false, code: 'too_unspecific' };
  return { ok: true };
}

// Hot-path form: findMatchingRule calls this per rule per decision, so the
// verdict is memoized per pattern string (the map is dropped wholesale past
// 5000 patterns — a DB row count that would mean something is very wrong).
const _usableCache = new Map();
function learnedPatternUsable(pattern, isSafeRegex) {
  const key = String(pattern);
  if (_usableCache.has(key)) return _usableCache.get(key);
  const ok = validateLearnedPattern(pattern, { isSafeRegex }).ok;
  if (_usableCache.size > 5000) _usableCache.clear();
  _usableCache.set(key, ok);
  return ok;
}

// A perm_rules entry is a `Tool(spec)` rule matched by
// lib/permission-match.js matchPermission. A rule whose syntax CTM's matcher can
// never satisfy silently grants nothing, and a rule carrying credential-shaped
// text stores a secret in plain text. validatePermRule is the ONE refusal gate
// every HTTP mint path shares (api-prompts `POST /api/tool-permissions/rules`,
// approve-all's group mint, the whitelist/block single-group mint).
//
// A secret-shaped substring: a credential must never be stored as rule text.
// A keyword counts only when a VALUE follows its separator — `Bash(get-login-password:*)`
// is the `:*` prefix form naming a command, not a credential.
const SECRET_LIKE = /(?:client_id|secret|token|password|api[_-]?key|bearer)\s*[=:]\s*[^\s*)]|\b\d{6,}-[a-z0-9]{20,}\.apps\.googleusercontent\.com\b|\b(?:sk|pk|ghp|glpat|xox[bpas])[-_][A-Za-z0-9]{10,}/i;

// → { ok: true, rule: <trimmed canonical form> } | { ok: false, code, error }
// parseRule is lib/permission-match.js parseRule, injected (this module stays
// require-free / pure). Omitted, the parse-based checks are skipped.
function validatePermRule(rule, { parseRule } = {}) {
  const r = String(rule ?? '').trim();
  if (r === '') return { ok: false, code: 'unparseable', error: 'Permission rule refused: unparseable' };
  if (r.length > 500) return { ok: false, code: 'too_long', error: 'Permission rule refused: too_long' };
  if (/[\r\n]/.test(r)) return { ok: false, code: 'multiline', error: 'Permission rule refused: multiline' };
  const hasParseRule = typeof parseRule === 'function';
  if (hasParseRule && !parseRule(r)) return { ok: false, code: 'unparseable', error: 'Permission rule refused: unparseable' };
  if (SECRET_LIKE.test(r)) return { ok: false, code: 'secret_like', error: 'Permission rule refused: secret_like' };
  const parsed = hasParseRule ? parseRule(r) : null;
  // CTM's matcher has no glob support for the file tools: `Read(//tmp/**)` and
  // `Read(/tmp/*)` never match. `Read(*)` parses as the whole-tool wildcard and
  // DOES match (commandMatchesSpec: parsed.wildcard → true), so it is exempt.
  if (/^(Read|Edit|Write)\(.*\*/.test(r) && !(parsed && parsed.wildcard)) {
    return { ok: false, code: 'glob_never_matches', error: 'Permission rule refused: glob_never_matches' };
  }
  if (/^WebFetch\(domain:/.test(r)) {
    return { ok: false, code: 'domain_never_matches', error: 'Permission rule refused: domain_never_matches' };
  }
  // A `*` inside a Bash EXACT spec (no `:*` prefix form) never matches a command.
  if (parsed && parsed.tool === 'Bash' && parsed.exact != null && parsed.exact.includes('*')) {
    return { ok: false, code: 'bash_glob_never_matches', error: 'Permission rule refused: bash_glob_never_matches' };
  }
  return { ok: true, rule: r };
}

module.exports = { RISK_ORDER, maxRisk, ruleNamesGrantTarget, LEARNED_RULE_HEADER_PROBES, validateLearnedPattern, learnedPatternUsable, SECRET_LIKE, validatePermRule };
