// Dangerous-command blocklist — post-validation refusal gate for auto-approval.
//
// There are NO built-in patterns. This module is 100% user-authored: the
// Permission tab lets the user add their own `customPatterns` (things to
// block) and `exceptions` (narrow "never block" overrides for a pattern that
// is too broad in one specific case). Nothing is blocked unless the user
// configured it, and the feature itself defaults to OFF (see
// lib/approval-blocklist-policy.js and api-prompts.js).
//
// History: this file used to ship 54 hardcoded regexes ported from
// ccmanager's autoApprovalVerifier.ts. One of them (`/\bshutdown\b/`) matched
// the literal text `shutdown\(` inside an `rg` search pattern and
// force-escalated a harmless code-search command. Removed
// by design decision rather than patching around false positives forever —
// every rule governing a command must be one the user actually wrote.

function _normalizeCommand(input) {
  if (!input) return '';
  if (typeof input === 'string') return input;
  // approval-agent context.command is always a string, but we defend anyway.
  try { return String(input); } catch { return ''; }
}

// --- User-configurable patterns (Permission tab) -------------------------
// customPatterns ("block this") and exceptions ("never block this") both live
// in the `approval_blocklist_config` setting and are passed into
// checkBlocklist()/checkBlocklistAnalyzed() by the approval agent. These are
// user-authored regexes on the user's own machine — still, we validate +
// ReDoS-guard them so a fat-fingered pattern can't wedge the approval path.
const CUSTOM_FLAGS_ALLOWED = 'imsu';
const CUSTOM_SOURCE_MAX = 200;
const CUSTOM_PATTERNS_MAX = 200;

// ReDoS guard — same shape as approval-agent's isSafeRegex (nested quantifiers
// are the main catastrophic-backtracking vector). Kept local so the worker has
// no cross-module dependency.
function _isSafeRegexSource(source) {
  if (/(\+|\*|\{)\)?(\+|\*|\?)/.test(source)) return false;       // nested quantifiers
  if ((source.match(/\|/g) || []).length > 20) return false;       // excessive alternation
  if (/\|\||^\||\|$/.test(source)) return false;                   // empty alternation → matches all
  return true;
}

// Validate one user pattern. Returns { ok, re?, normalized?, error? }. Pure — the
// API layer uses it to reject bad input with a message; checkBlocklist uses it to
// skip (not throw on) a stored pattern that somehow became invalid.
function validateUserPattern(p) {
  if (!p || typeof p !== 'object') return { ok: false, error: 'pattern must be an object' };
  const source = typeof p.source === 'string' ? p.source.trim() : '';
  if (!source) return { ok: false, error: 'regex is required' };
  if (source.length > CUSTOM_SOURCE_MAX) return { ok: false, error: `regex too long (max ${CUSTOM_SOURCE_MAX} chars)` };
  const flags = typeof p.flags === 'string' ? p.flags : '';
  for (const f of flags) if (!CUSTOM_FLAGS_ALLOWED.includes(f)) return { ok: false, error: `unsupported flag "${f}" (allowed: ${CUSTOM_FLAGS_ALLOWED})` };
  if (new Set(flags).size !== flags.length) return { ok: false, error: 'duplicate regex flag' };
  if (!_isSafeRegexSource(source)) return { ok: false, error: 'regex rejected (nested quantifiers / excessive alternation — possible ReDoS)' };
  let re;
  try { re = new RegExp(source, flags); } catch (e) { return { ok: false, error: `invalid regex: ${e.message}` }; }
  return {
    ok: true,
    re,
    normalized: {
      source,
      flags,
      reason: String(p.reason || '').slice(0, 200).trim() || 'Custom blocklist pattern',
      category: (String(p.category || 'custom').slice(0, 40).trim() || 'custom'),
    },
  };
}

// Coerce a raw config object into the shape checkBlocklist expects, dropping
// anything malformed. A legacy `disabledIds` field (from before the built-ins
// were removed) is simply not read here — it is silently ignored rather than
// throwing. Returns { customPatterns: [{re, reason, category, id}],
// exceptions: [{re, reason, id}] }.
function _resolveConfig(config) {
  const customPatterns = [];
  const exceptions = [];
  if (config && typeof config === 'object') {
    const customs = Array.isArray(config.customPatterns) ? config.customPatterns.slice(0, CUSTOM_PATTERNS_MAX) : [];
    customs.forEach((p, i) => {
      const v = validateUserPattern(p);
      if (v.ok) customPatterns.push({ re: v.re, reason: v.normalized.reason, category: v.normalized.category, id: (p && p.id != null) ? p.id : `c${i}` });
    });
    // Exceptions ("never block") — user-authored allow-overrides for blocklist
    // matches. Same validation/ReDoS guard as custom patterns.
    const excs = Array.isArray(config.exceptions) ? config.exceptions.slice(0, CUSTOM_PATTERNS_MAX) : [];
    excs.forEach((p, i) => {
      const v = validateUserPattern(p);
      if (v.ok) exceptions.push({ re: v.re, reason: v.normalized.reason, id: (p && p.id != null) ? p.id : `e${i}` });
    });
  }
  return { customPatterns, exceptions };
}

// Check a command against the blocklist.
// Returns { blocked: true, reason, category, patternId: null, custom: true, customId }
// on first match, or { blocked: false } otherwise.
//
// `config` ({ customPatterns, exceptions }) is entirely user-authored — there
// are no built-in defaults. A matching exception ("never block") suppresses
// any match — the result carries `exempted: true` plus the suppressed match
// details so callers can audit-log the override. Omitting `config` (or an
// empty one) always returns `{ blocked: false }`.
//
// This is synchronous and O(N patterns); custom patterns are ReDoS-guarded at
// validation time, so there's no catastrophic backtracking concern even on
// adversarial input.
function checkBlocklist(command, config) {
  const cmd = _normalizeCommand(command);
  if (!cmd) return { blocked: false };
  const { customPatterns, exceptions } = _resolveConfig(config);
  let match = null;
  for (const c of customPatterns) {
    if (c.re.test(cmd)) {
      match = { blocked: true, reason: c.reason, category: c.category, patternId: null, custom: true, customId: c.id };
      break;
    }
  }
  if (!match) return { blocked: false };
  // A user "never block" override suppresses the match (only evaluated when
  // something matched, so the common path stays cheap).
  for (const e of exceptions) {
    if (e.re.test(cmd)) {
      return {
        blocked: false, exempted: true, exceptionId: e.id, exceptionReason: e.reason,
        suppressed: { reason: match.reason, category: match.category, patternId: match.patternId },
      };
    }
  }
  return match;
}

function _rawException(match, command, exceptions) {
  for (const exception of exceptions) {
    if (!exception.re.test(command)) continue;
    return {
      blocked: false,
      exempted: true,
      exceptionId: exception.id,
      exceptionReason: exception.reason,
      semanticRole: 'raw_text',
      suppressed: { reason: match.reason, category: match.category, patternId: match.patternId },
    };
  }
  return match;
}

// Canonical semantic blocklist evaluation. The analysis-integrity gates below
// (incomplete analysis, unsafe/unverified apply_patch) run regardless of
// whether the user has configured any custom patterns — they are evidence
// integrity checks, not blocklist rules, and only apply once the caller has
// already decided the blocklist is enabled. Custom patterns and exceptions
// are evaluated against the raw command text (their historical, explicitly
// raw-text meaning).
function checkBlocklistAnalyzed(command, analysis, config, options = {}) {
  const rawCommand = _normalizeCommand(options.rawCommand ?? command);
  const { customPatterns, exceptions } = _resolveConfig(config);
  if (!analysis || analysis.status !== 'complete') {
    return {
      blocked: true,
      analysisRequired: true,
      reasonCode: analysis?.diagnostics?.[0]?.code || 'analysis_unavailable',
      reason: 'Shell action analysis is incomplete; manual review required',
      category: 'analysis',
      patternId: null,
      semanticRole: 'analysis_status',
      analysisRevision: analysis?.revision || '',
      actionDigest: analysis?.actionDigest || '',
    };
  }

  const unsafePatch = (analysis.fileChanges || []).find(change => (
    !change.withinProject || change.traversal || change.symlinkEscape || change.targetUnverifiable
  ));
  if (unsafePatch) {
    const reasonCode = !unsafePatch.withinProject || unsafePatch.traversal
      ? 'patch_target_outside_project'
      : unsafePatch.targetUnverifiable ? 'patch_target_unverifiable' : 'patch_target_symlink_escape';
    return {
      blocked: true, analysisRequired: true, reasonCode,
      reason: `Patch target requires review: ${unsafePatch.rawTarget || unsafePatch.target}`,
      category: 'analysis', patternId: null, semanticRole: 'file_target',
      matchedSpan: unsafePatch.sourceSpan || null,
      analysisRevision: analysis.revision, actionDigest: analysis.actionDigest,
    };
  }
  const unknownPatch = (analysis.actions || []).find(action => (
    action.executable === 'apply_patch' && action.provenance !== 'provider_builtin' && action.provenance !== 'resolved_trusted'
  ));
  if (unknownPatch) {
    return {
      blocked: true, analysisRequired: true, reasonCode: 'patch_executable_unverified',
      reason: 'apply_patch executable provenance is not verified', category: 'analysis',
      patternId: null, semanticRole: 'executable_provenance', matchedSpan: unknownPatch.executableSpan || null,
      analysisRevision: analysis.revision, actionDigest: analysis.actionDigest,
    };
  }
  const invalidPatchInput = (analysis.actions || []).find(action => {
    if (action.executable !== 'apply_patch') return false;
    const inputs = (analysis.inputs || []).filter(input => input.consumerAction === action.index);
    return action.arguments.length > 0
      || inputs.length !== 1
      || inputs[0].kind !== 'heredoc'
      || !inputs[0].quotedDelimiter
      || inputs[0].fd !== 0;
  });
  if (invalidPatchInput || ((analysis.actions || []).some(action => action.executable === 'apply_patch') && !(analysis.fileChanges || []).length)) {
    return {
      blocked: true, analysisRequired: true, reasonCode: invalidPatchInput ? 'patch_input_unverified' : 'patch_payload_malformed',
      reason: invalidPatchInput ? 'apply_patch input contract is not verified' : 'apply_patch payload has no verified file operations',
      category: 'analysis', patternId: null, semanticRole: 'patch_input',
      matchedSpan: invalidPatchInput?.sourceSpan || null,
      analysisRevision: analysis.revision, actionDigest: analysis.actionDigest,
    };
  }

  let match = null;
  for (const custom of customPatterns) {
    if (!custom.re.test(rawCommand)) continue;
    match = {
      blocked: true, reason: custom.reason, category: custom.category, patternId: null,
      custom: true, customId: custom.id, semanticRole: 'raw_text',
      analysisRevision: analysis.revision, actionDigest: analysis.actionDigest,
    };
    break;
  }
  if (!match) {
    return {
      blocked: false, continueCascade: true,
      analysisRevision: analysis.revision, actionDigest: analysis.actionDigest,
    };
  }
  return _rawException(match, rawCommand, exceptions);
}

// Legacy helper — check multiple strings at once (e.g. tool name + command).
function checkBlocklistMulti(fields, config) {
  for (const v of fields) {
    const res = checkBlocklist(v, config);
    if (res.blocked) return res;
  }
  return { blocked: false };
}

module.exports = {
  checkBlocklist,
  checkBlocklistAnalyzed,
  checkBlocklistMulti,
  validateUserPattern,
};
