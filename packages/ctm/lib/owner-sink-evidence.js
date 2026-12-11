'use strict';

// The ONE decoder
// that turns a `memda_writing_check` PostToolUse `tool_response` into the check's own `evidence`
// object, plus the pure reductions the publish gate reads off it (status, blocking claims, counts and
// the closed-vocabulary gap codes).
//
// Extracted verbatim from lib/api/ingress.js so the decoder is a module of its own (that file is at
// the file-size cap). PURE and dependency-free apart from the printed-text decoder it shares with the
// landing rewake (./hook-response-text) and the sink registry (../../shared/owner-sinks); it never
// reads the clock, the environment, a database or the network.
//
// TOOL FACTS, NEVER USER FACTS. Only COUNTS, the closed-vocabulary status and gap CODES leave this
// module; a claim, a quote or a piece of private text never does (the counts reduction stores the
// gap CODE only — never its `detail`).

const ownerSinks = require('@memda/shared/owner-sinks');
// The ONE decoder that turns a PostToolUse `tool_response` into the text the
// tool printed. The publish gate reads the check's own RESULT through it, so a string, an MCP content
// array and a structured object all resolve the same way (the same module lib/landing-rewake already
// uses for a tool's printed text).
const hookResponseText = require('./hook-response-text');

// ── The check's own RESULT, read off the PostToolUse `tool_response`. The
// result may arrive as an OBJECT already carrying `evidence`, as TEXT containing the result JSON, or
// as an MCP content ARRAY whose blocks carry that text — all three resolve here, and anything
// unreadable is `null` (which records status 'unknown' and can never deny). Only COUNTS and the
// closed-vocabulary status/gap codes leave this module; a claim or a quote never does.

function isPlainRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** The index of the `}` that closes the JSON object opened at `start`, or -1 (string-aware). */
function matchingJsonObjectEnd(text, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') { depth -= 1; if (depth === 0) return i; }
  }
  return -1;
}

/** The first JSON object in a printed text that carries an `evidence` object, or null. */
function firstEvidenceInJsonText(text) {
  if (typeof text !== 'string' || !text) return null;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== '{') continue;
    const end = matchingJsonObjectEnd(text, i);
    if (end < 0) break; // an unbalanced tail: nothing parseable remains
    let parsed = null;
    try { parsed = JSON.parse(text.slice(i, end + 1)); } catch { parsed = null; }
    if (isPlainRecord(parsed) && isPlainRecord(parsed.evidence)) return parsed.evidence;
    i = end;
  }
  return null;
}

/** Depth-first search for an OBJECT result that already carries `evidence` (any of the three shapes). */
function findEvidenceRecord(value, depth = 0) {
  if (value === null || typeof value !== 'object' || depth > 6) return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findEvidenceRecord(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (isPlainRecord(value.evidence)) return value.evidence;
  for (const item of Object.values(value)) {
    const found = findEvidenceRecord(item, depth + 1);
    if (found) return found;
  }
  return null;
}

/** The `evidence` object inside one tool result value (any of the three wire shapes), or null. */
function evidenceFromResult(raw) {
  if (raw === undefined || raw === null) return null;
  const direct = findEvidenceRecord(raw);
  if (direct) return direct;
  // The remaining shapes are TEXT: join the printed leaves (lib/hook-response-text.js) and parse the
  // first JSON object that carries an `evidence` key.
  return firstEvidenceInJsonText(hookResponseText.toolResponseText(raw));
}

/**
 * The `evidence` object of a check's PostToolUse result, or null when it cannot be read. The result
 * rides `tool_response`/`tool_result` either on the structured body (a direct route, an in-process
 * test) or inside the RAW forwarded hook JSON on `payload.payload` (bin/claude-hook.js forwards the
 * provider's own payload there — the same place rawToolInputOf reads a check's draft from).
 */
function checkEvidenceObject(payload) {
  const source = payload && typeof payload === 'object' ? payload : {};
  const candidates = [];
  if (source.tool_response !== undefined) candidates.push(source.tool_response);
  else if (source.tool_result !== undefined) candidates.push(source.tool_result);
  if (typeof source.payload === 'string' && source.payload) {
    try {
      const parsed = JSON.parse(source.payload);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if (parsed.tool_response !== undefined) candidates.push(parsed.tool_response);
        else if (parsed.tool_result !== undefined) candidates.push(parsed.tool_result);
      }
    } catch {
      // expected: an unparsable raw payload carries no check result — the turn simply records 'unknown'
    }
  }
  for (const raw of candidates) {
    try {
      const evidence = evidenceFromResult(raw);
      if (evidence) return evidence;
    } catch {
      // expected: a result this decoder cannot walk is "no evidence" — the caller records 'unknown'
    }
  }
  return null;
}

/** `{ status, blocking }` for the receipt: the check's status and its normalised blocking claims. */
function checkOutcomeOf(evidence) {
  if (!isPlainRecord(evidence)) return { status: 'unknown', blocking: [] };
  const status = typeof evidence.status === 'string' ? evidence.status : 'unknown';
  const findings = Array.isArray(evidence.findings) ? evidence.findings : [];
  const blocking = [];
  for (const finding of findings) {
    if (!isPlainRecord(finding)) continue;
    if (finding.severity !== 'blocking' || finding.disputed === true) continue;
    if (typeof finding.claim !== 'string') continue;
    const claim = ownerSinks.normaliseClaim(finding.claim);
    if (claim) blocking.push(claim);
  }
  return { status, blocking };
}

/** The COUNTS the ledger stores for a check call: numbers and closed-vocabulary gap codes only. */
function checkEvidenceCounts(evidence) {
  if (!isPlainRecord(evidence)) return { status: 'unknown', findings: 0, blocking: 0, disputed: 0, gaps: [] };
  const status = typeof evidence.status === 'string' ? evidence.status : 'unknown';
  const findings = Array.isArray(evidence.findings) ? evidence.findings : [];
  let blocking = 0;
  let disputed = 0;
  for (const finding of findings) {
    if (!isPlainRecord(finding)) continue;
    if (finding.disputed === true) disputed += 1;
    if (finding.severity === 'blocking' && finding.disputed !== true) blocking += 1;
  }
  const rawGaps = evidence.coverage && Array.isArray(evidence.coverage.gaps) ? evidence.coverage.gaps : [];
  const gaps = [];
  // buildCoverage (packages/agent/lib/linked-coverage.js:124): a gap is an OBJECT `{ code, detail,
  // next }`, not a bare string. Read the CODE only — `detail` is private content and is never stored
  // — while still accepting a bare string for a caller that sends one. Empty and malformed entries
  // (null, {}, a number, an object with no string `code`) are skipped, and codes are de-duplicated.
  for (const gap of rawGaps) {
    const code = typeof gap === 'string' ? gap : (gap && typeof gap.code === 'string' ? gap.code : '');
    if (code && !gaps.includes(code)) gaps.push(code);
  }
  return { status, findings: findings.length, blocking, disputed, gaps };
}

/**
 * The newest check whose draft covers `text` by the same Jaccard test, or null.
 *
 * A check covers a send only on the SAME rule surface, so `ruleSurface` (when
 * given) is one more condition — the check must have been run for exactly that surface. `undefined`
 * means "do not filter by surface at all" (the CTM_OWNER_SINK_SURFACE flag is off, i.e. the
 * legacy behaviour), and a check that stored NO surface (`null`) covers nothing here: an
 * un-surfaced check may not stand in for a chat/email/document one.
 * @param {Array<{draft:Set<number>, surface?:string|null}>} checks
 * @param {string} text
 * @param {string|undefined} [ruleSurface]
 */
function newestCoveringCheck(checks, text, ruleSurface) {
  for (let i = checks.length - 1; i >= 0; i -= 1) {
    const check = checks[i];
    if (!check || !(check.draft instanceof Set)) continue;
    if (ruleSurface !== undefined && check.surface !== ruleSurface) continue;
    if (ownerSinks.shingleJaccardWithSet(check.draft, text) >= ownerSinks.MATCH_JACCARD) return check;
  }
  return null;
}

module.exports = {
  isPlainRecord,
  matchingJsonObjectEnd,
  firstEvidenceInJsonText,
  findEvidenceRecord,
  evidenceFromResult,
  checkEvidenceObject,
  checkOutcomeOf,
  checkEvidenceCounts,
  newestCoveringCheck,
};
