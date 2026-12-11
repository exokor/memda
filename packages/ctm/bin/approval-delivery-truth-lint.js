#!/usr/bin/env node
'use strict';

// approval-delivery-truth-lint.js
// This lint enforces rules L-1..L-8. Each rule names a
// concrete file/symbol and FAILS CLOSED with RULE_TARGET_MISSING when that target
// is gone (a rename/deletion is loud, never a silent pass) — the lint's own
// "Failure mode when stale" note.
//
// Extraction: brace-matched spans are located on a comment/string-masked copy of
// the source using tools/lib/lint-mask.js's maskNonCode (the SAME masked extractor
// tools/file-size-lint.js's measureFunction uses, reused here directly — offsets
// are preserved so masked-text indices line up with the raw source). Neither
// bin/round3-target-lint.js nor tools/file-size-lint.js exposes a helper that
// returns the RAW TEXT of a function span (file-size-lint's measureFunction only
// returns a {startLine,endLine,length} triple) — L-1/L-4 need the actual text to
// scan inside, so this file adds one small (~40-line) brace-matching walker below
// (matchingDelim / findFunctionSpan / nestedRanges), built on maskNonCode.
//
// CLI: node bin/approval-delivery-truth-lint.js [--root <dir>] [--expect-red L-2,L-3,L-6] [--json]
//   --root        repo root to lint (default: the packages/ctm checkout
//                  this script lives in) — a red-first check points this at a temp dir
//                  materialized from a `git show <rev>:...` checkout.
//   --expect-red  comma-separated rule ids allowed to be RED. A rule NOT in this
//                  list that is RED fails the run; a rule IN this list that is
//                  GREEN also fails the run ("expected red but green" — forces
//                  the follow-up fix to remove the allowance once it actually fixes things).
//   --json        machine-readable {results, expectRed, problems} on stdout.

const fs = require('node:fs');
const path = require('node:path');
const { maskNonCode, stripComments } = require('../../../tools/lib/lint-mask');
const { readLintSource } = require('../../../tools/lib/a4-virtual');
const { readSplitSource } = require('../lib/split-logical-source');

// ---------------------------------------------------------------------------
// Small brace-matched extractor (no reusable raw-text span
// extractor exists in round3-target-lint.js/file-size-lint.js, so this is a
// minimal one built directly on tools/lib/lint-mask.js's offset-preserving mask).
// ---------------------------------------------------------------------------

function matchingDelim(text, openIndex, openChar, closeChar) {
  let depth = 0;
  for (let i = openIndex; i < text.length; i += 1) {
    if (text[i] === openChar) depth += 1;
    else if (text[i] === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// Locates `function name(...) { ... }` (or `async function name(...) { ... }`)
// on masked text and returns the [start,end) char span of its `{...}` body.
// Returns null (never throws) — callers turn that into RULE_TARGET_MISSING.
function findFunctionSpan(masked, startPattern) {
  const match = new RegExp(startPattern, 'm').exec(masked);
  if (!match) return null;
  const parenIndex = masked.indexOf('(', match.index);
  if (parenIndex < 0) return null;
  const parenClose = matchingDelim(masked, parenIndex, '(', ')');
  if (parenClose < 0) return null;
  const braceOpen = masked.indexOf('{', parenClose);
  if (braceOpen < 0) return null;
  const braceClose = matchingDelim(masked, braceOpen, '{', '}');
  if (braceClose < 0) return null;
  return { start: braceOpen, end: braceClose + 1 };
}

// Ranges of nested function/arrow bodies within `text`, so a top-level scan
// for `return ...` doesn't mistake a nested closure's own return for the
// outer function's contract (e.g. the `(() => { try { return x } catch {} })()`
// IIFE pattern seen in approval-agent.js).
function nestedRanges(text) {
  const ranges = [];
  const arrowRe = /=>\s*\{/g;
  let m;
  while ((m = arrowRe.exec(text))) {
    const braceIndex = text.indexOf('{', m.index);
    const close = matchingDelim(text, braceIndex, '{', '}');
    if (close > 0) ranges.push([braceIndex, close]);
  }
  const funcRe = /\bfunction\b[^{(]*\([^)]*\)\s*\{/g;
  while ((m = funcRe.exec(text))) {
    const braceIndex = text.indexOf('{', m.index + m[0].length - 1);
    const close = matchingDelim(text, braceIndex, '{', '}');
    if (close > 0) ranges.push([braceIndex, close]);
  }
  return ranges;
}

function inNestedRange(index, ranges) {
  return ranges.some(([start, end]) => index > start && index < end);
}

// The value expression immediately after `<key>:` up to the next top-level
// comma (or the enclosing brace/paren closing), used by L-3 to test whether
// `writesPending` appears IN THE SAME EXPRESSION as a `state:`/`unavailable:`
// assignment (as opposed to merely being a sibling key in the same object
// literal, which is fine — see lib/approval-agent.js's snapshot objects).
function valueSpansAfterKey(text, key) {
  const spans = [];
  const re = new RegExp(`\\b${key}\\s*:`, 'g');
  let m;
  while ((m = re.exec(text))) {
    let i = re.lastIndex;
    let depth = 0;
    const start = i;
    while (i < text.length) {
      const c = text[i];
      if (c === '(' || c === '[' || c === '{') depth += 1;
      else if (c === ')' || c === ']' || c === '}') {
        if (depth === 0) break;
        depth -= 1;
      } else if (c === ',' && depth === 0) break;
      i += 1;
    }
    spans.push(text.slice(start, i));
  }
  return spans;
}

// ---------------------------------------------------------------------------
// File helpers
// ---------------------------------------------------------------------------

// Memoization: this lint's test suite calls evaluate() (all 8 rules) many
// times per process against a small, overlapping set of files (several rules
// share approval-agent.js / lib/approval-*.js / lib/headless-term-service.js),
// and against BOTH a materialized base-SHA snapshot and the HEAD checkout — so
// the same file gets read + maskNonCode()'d repeatedly. Cache by
// (absPath, mtimeMs, size) so an unchanged file is read/masked once per process.
const _sourceCache = new Map(); // absPath -> { mtimeMs, size, source, masked }

function _sourceCacheEntry(absPath) {
  let st;
  try {
    st = fs.statSync(absPath);
  } catch {
    return null;
  }
  const cached = _sourceCache.get(absPath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached;
  const entry = { mtimeMs: st.mtimeMs, size: st.size, source: readLintSource(absPath), masked: null };
  _sourceCache.set(absPath, entry);
  return entry;
}

function readSource(root, relFile) {
  const entry = _sourceCacheEntry(path.join(root, relFile));
  return entry ? entry.source : null;
}

// Same cache entry as readSource(); lazily computes + memoizes maskNonCode(source)
// so callers that need both the raw source (for a null/targetMissing check) and the
// masked copy don't mask twice, and repeated calls across rules/tests don't re-mask.
function maskedSourceFor(root, relFile) {
  const entry = _sourceCacheEntry(path.join(root, relFile));
  if (!entry) return null;
  if (entry.masked === null) entry.masked = maskNonCode(entry.source);
  return entry.masked;
}

function walkJsFiles(root, { excludeDirNames, excludeRelPrefixes }) {
  const out = [];
  (function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).replace(/\\/g, '/');
      if (entry.isDirectory()) {
        if (excludeDirNames.has(entry.name)) continue;
        walk(full);
      } else if (entry.name.endsWith('.js')) {
        if (excludeRelPrefixes.some(prefix => rel.startsWith(prefix))) continue;
        out.push(rel);
      }
    }
  })(root);
  return out;
}

function targetMissing(target) {
  return { missing: true, target };
}

// ---------------------------------------------------------------------------
// No bare false: brace-matched body of handleApprovalCheck and
// handleApprovalRescueCandidate in approval-agent.js. Fails on any
// `return false`/`return null`, or a returned object literal missing a
// `reasonCode` key — the rule binds this to BOTH functions:
// handleApprovalRescueCandidate's pre-existing
// `{handled, reason, ...}` shape is NOT exempt just because an earlier
// change never touched it — that is exactly the kind of
// still-red finding this lint exists to surface, not paper over. Findings
// are prefixed per-function (`${fn}: ...`) so --json output lets the follow-up fix see
// each function's remaining work independently.
// ---------------------------------------------------------------------------

function ruleL1(root) {
  const rel = 'approval-agent.js';
  const source = readSource(root, rel);
  if (source == null) return targetMissing(rel);
  const masked = maskedSourceFor(root, rel);
  const violations = [];
  const byFunction = {};
  const targets = [
    { fn: 'handleApprovalCheck', requireReasonCode: true },
    { fn: 'handleApprovalRescueCandidate', requireReasonCode: true },
  ];
  for (const { fn, requireReasonCode } of targets) {
    const span = findFunctionSpan(masked, `\\basync\\s+function\\s+${fn}\\s*\\(|\\bfunction\\s+${fn}\\s*\\(`);
    if (!span) return targetMissing(`${rel}::${fn}`);
    const body = masked.slice(span.start, span.end);
    const nested = nestedRanges(body);
    byFunction[fn] = [];

    const bareRe = /\breturn\s+(false|null)\s*[;)]/g;
    let m;
    while ((m = bareRe.exec(body))) {
      if (!inNestedRange(m.index, nested)) {
        const finding = `${fn}: bare "return ${m[1]}"`;
        violations.push(finding);
        byFunction[fn].push(finding);
      }
    }

    if (requireReasonCode) {
      const objRe = /\breturn\s*\{/g;
      while ((m = objRe.exec(body))) {
        if (inNestedRange(m.index, nested)) continue;
        const braceIndex = body.indexOf('{', m.index);
        const close = matchingDelim(body, braceIndex, '{', '}');
        if (close < 0) continue;
        const literal = body.slice(braceIndex, close + 1);
        if (!/\breasonCode\b/.test(literal)) {
          const finding = `${fn}: return object literal without reasonCode key (offset ${m.index})`;
          violations.push(finding);
          byFunction[fn].push(finding);
        }
      }
    }
  }
  return { violations, byFunction };
}

// ---------------------------------------------------------------------------
// Latch banned: whole packages/ctm/ (excluding tests/fixtures/**
// and this lint file itself) must not reference the pre-existing latch identifiers.
// ---------------------------------------------------------------------------

const L2_BANNED_IDENTIFIERS = ['_rememberFailedTransition', '_failedProviderTransitions', '_failedTransitionMatches'];

function ruleL2(root) {
  const selfRel = path.relative(root, __filename).replace(/\\/g, '/');
  const files = walkJsFiles(root, {
    excludeDirNames: new Set(['node_modules', '.git']),
    excludeRelPrefixes: ['tests/fixtures/'],
  });
  const violations = [];
  for (const rel of files) {
    if (rel === selfRel) continue;
    const masked = maskedSourceFor(root, rel);
    for (const id of L2_BANNED_IDENTIFIERS) {
      if (new RegExp(`\\b${id}\\b`).test(masked)) violations.push(`${rel}: ${id}`);
    }
  }
  return { violations };
}

// ---------------------------------------------------------------------------
// No quiescence gating: approval-agent.js, lib/pty-approval-scheduler.js,
// lib/approval-broker.js must never let `writesPending` appear in the same
// expression as the string 'missing', the identifier `unavailable`, or a
// `state:` key's value (writesPending is advisory-only, never state-deriving).
// ---------------------------------------------------------------------------

function ruleL3(root) {
  const files = ['approval-agent.js', 'lib/pty-approval-scheduler.js', 'lib/approval-broker.js'];
  const violations = [];
  for (const rel of files) {
    const source = readSource(root, rel);
    if (source == null) return targetMissing(rel);
    const masked = maskedSourceFor(root, rel);
    for (const key of ['state', 'unavailable']) {
      for (const span of valueSpansAfterKey(masked, key)) {
        if (/\bwritesPending\b/.test(span)) violations.push(`${rel}: writesPending in "${key}:" value expression`);
      }
    }
    const ternaryRe = /\bwritesPending\b[^;,{}]{0,80}\?\s*['"]?(?:missing|unavailable)['"]?/g;
    let m;
    while ((m = ternaryRe.exec(masked))) violations.push(`${rel}: writesPending drives a missing/unavailable ternary (offset ${m.index})`);
  }
  return { violations };
}

// ---------------------------------------------------------------------------
// map-presence banned: lib/headless-term-service.js must not use
// `writeQueues.has(` to compute a reply field, and its viewport-text
// present (missing:false) reply must carry contractVersion.
// ---------------------------------------------------------------------------

function ruleL4(root) {
  const rel = 'lib/headless-term-service.js';
  // Resolve the supplied project, including isolated fixtures; never fall back to this checkout.
  let source;
  try { source = readSplitSource(path.resolve(root, rel)); }
  catch { return targetMissing(rel); }
  if (source == null) return targetMissing(rel);
  const masked = maskNonCode(source); // structural (writeQueues.has() is code, not string content)
  const violations = [];
  if (/writeQueues\.has\(/.test(masked)) violations.push(`${rel}: writeQueues.has( used to compute a reply field`);

  // String-literal content ('viewport-text', missing:false) must survive here —
  // maskNonCode blanks string bodies — so read content off a comments-only-
  // masked copy, but do brace/paren MATCHING on `masked` (a string literal's
  // own stray "(" would otherwise desync the walk). Both `stripped` and
  // `masked` preserve source offsets 1:1 (tools/lib/lint-mask.js replaces chars in
  // place, never removes them), so an offset found in one is valid in the other.
  //
  // Walk every postMessage(...) call (not just the first "viewport-text" hit —
  // the missing:true early-return reply is also type:'viewport-text' but has
  // no contractVersion by design; naively matching forward from the FIRST hit
  // for "missing: false" would drift into a LATER, unrelated call) and find
  // the one whose OWN call text carries both "viewport-text" and "missing: false".
  const stripped = stripComments(source);
  let searchFrom = 0;
  let presentCallText = null;
  for (;;) {
    const postIndex = masked.indexOf('postMessage(', searchFrom);
    if (postIndex < 0) break;
    const parenIndex = masked.indexOf('(', postIndex);
    const parenClose = matchingDelim(masked, parenIndex, '(', ')');
    if (parenClose < 0) break;
    const callText = stripped.slice(parenIndex, parenClose + 1);
    if (/['"]viewport-text['"]/.test(callText) && /missing:\s*false/.test(callText)) {
      presentCallText = callText;
      break;
    }
    searchFrom = parenClose + 1;
  }
  if (presentCallText == null) return targetMissing(`${rel}::viewport-text present reply`);
  if (!/\bcontractVersion\b/.test(presentCallText)) violations.push(`${rel}: viewport-text present reply lacks contractVersion`);
  return { violations };
}

// ---------------------------------------------------------------------------
// Reason enum closed: every string literal passed as reasonCode/
// evidenceCode across the four delivery files (approval-agent.js,
// lib/pty-approval-scheduler.js, lib/approval-broker.js,
// lib/headless-term-service.js) must be EITHER a key of APPROVAL_REASON OR a
// member of lib/approval-reason-codes.js's INTERNAL_EVIDENCE_CODES set
// (transport-internal evidenceCode strings
// that are never returned as a reasonCode and never reach a human surface —
// deliberately empty until the follow-up fix audits and lists them by name). Every
// APPROVAL_REASON key used must have a fixture under
// tests/fixtures/approval-reasons/.
// ---------------------------------------------------------------------------

const L5_DELIVERY_FILES = [
  'approval-agent.js',
  'lib/pty-approval-scheduler.js',
  'lib/approval-broker.js',
  'lib/headless-term-service.js',
];

function ruleL5(root) {
  // Loaded from `root`, not from this script's own fixed location: --root
  // points at a materialized copy that has no
  // lib/approval-reason-codes.js at all, and that absence must itself surface
  // as RULE_TARGET_MISSING rather than silently falling back to the real repo's copy.
  const reasonCodesPath = path.join(root, 'lib', 'approval-reason-codes.js');
  if (!fs.existsSync(reasonCodesPath)) return targetMissing('lib/approval-reason-codes.js');
  let reasonCodes;
  try {
    delete require.cache[require.resolve(reasonCodesPath)];
    // eslint-disable-next-line global-require, import/no-dynamic-require
    reasonCodes = require(reasonCodesPath);
  } catch (error) {
    return { error: `lib/approval-reason-codes.js failed to load: ${error.message}` };
  }
  if (!reasonCodes || typeof reasonCodes.isApprovalReason !== 'function') {
    return targetMissing('lib/approval-reason-codes.js::isApprovalReason');
  }
  const internalCodes = reasonCodes.INTERNAL_EVIDENCE_CODES instanceof Set
    ? reasonCodes.INTERNAL_EVIDENCE_CODES
    : new Set();
  const violations = [];
  const nonEnum = new Set();
  // Accept single-, double-, and non-interpolated backtick-quoted literals.
  // The [A-Za-z0-9_]+ body itself already excludes anything containing a
  // template `${...}` interpolation (which would fail to match at all), so a
  // genuinely dynamic template expression is correctly left unmatched here.
  const codeRe = /\b(?:reasonCode|evidenceCode)\s*:\s*(?:'([A-Za-z0-9_]+)'|"([A-Za-z0-9_]+)"|`([A-Za-z0-9_]+)`)/g;
  // The simple matcher above only saw a code assigned
  // DIRECTLY (`reasonCode: 'x'`). Every conditional form — `evidenceCode: a ?
  // 'x' : 'y'`, `evidenceCode: a || 'x'` — slipped past the closed-enum check
  // entirely, which is exactly how `headless_current_frame` stayed
  // undocumented until now. The whole value expression after
  // the key is scanned for string literals.
  const literalRe = /'([A-Za-z0-9_]+)'|"([A-Za-z0-9_]+)"|`([A-Za-z0-9_]+)`/g;
  function codesInFile(stripped) {
    const codes = new Set();
    codeRe.lastIndex = 0;
    let m;
    while ((m = codeRe.exec(stripped))) codes.add(m[1] || m[2] || m[3]);
    for (const key of ['reasonCode', 'evidenceCode']) {
      for (const span of valueSpansAfterKey(stripped, key)) {
        // Only conditional/fallback expressions — a bare literal is already
        // covered above, and a span with no quote at all has nothing to add.
        literalRe.lastIndex = 0;
        let lit;
        while ((lit = literalRe.exec(span))) {
          // Only literals in a RESULT position (`? 'x'`, `: 'y'`, `|| 'z'`,
          // `?? 'z'`, or the head of the span). A literal on the right of a
          // comparison (`interaction.kind === 'approval' ? …`) is a predicate,
          // not a code, and must not be treated as one.
          const before = span.slice(0, lit.index).replace(/\s+$/, '');
          if (before !== '' && !/[?:|]$/.test(before)) continue;
          codes.add(lit[1] || lit[2] || lit[3]);
        }
      }
    }
    return codes;
  }
  for (const rel of L5_DELIVERY_FILES) {
    const source = readSource(root, rel);
    if (source == null) return targetMissing(rel);
    // Needs the string CONTENT ('host_contract_mismatch' etc) — maskNonCode
    // blanks it, so scan the comments-only-masked copy instead.
    const stripped = stripComments(source);
    for (const code of codesInFile(stripped)) {
      if (!reasonCodes.isApprovalReason(code)) {
        if (internalCodes.has(code)) continue;
        nonEnum.add(`${rel}: "${code}"`);
        continue;
      }
      const fixturePath = path.join(root, 'tests/fixtures/approval-reasons', `${code}.json`);
      if (!fs.existsSync(fixturePath)) violations.push(`${rel}: enum key "${code}" has no fixture`);
    }
  }
  for (const entry of nonEnum) violations.push(`non-enum, non-internal code used: ${entry}`);
  return { violations };
}

// ---------------------------------------------------------------------------
// Budget derived: lib/pty-approval-scheduler.js and
// lib/approval-admission.js must not use the literal 2000ms deadline/TTL —
// deliveries must derive it from computeDeliveryBudget() (lib/approval-budget.js).
// ---------------------------------------------------------------------------

function ruleL6(root) {
  const checks = [
    { rel: 'lib/pty-approval-scheduler.js', pattern: /scheduleTimeoutMs\s*\|\|\s*2000\b/ },
    { rel: 'lib/approval-admission.js', pattern: /\bMAX_LEASE_TTL_MS\s*=\s*2000\b/ },
  ];
  const violations = [];
  const seenFiles = new Set();
  for (const { rel, pattern } of checks) {
    if (!seenFiles.has(rel)) {
      seenFiles.add(rel);
      const source = readSource(root, rel);
      if (source == null) return targetMissing(rel);
    }
    const masked = maskedSourceFor(root, rel);
    if (pattern.test(masked)) violations.push(`${rel}: ${pattern}`);
  }
  return { violations };
}

// ---------------------------------------------------------------------------
// Breaker logged: lib/approval-breaker.js (not yet landed) —
// every state-transition path (open/succeed/reset) must call both
// log( and record(. Fails closed with RULE_TARGET_MISSING until the file exists.
// ---------------------------------------------------------------------------

function ruleL7(root) {
  const rel = 'lib/approval-breaker.js';
  const source = readSource(root, rel);
  if (source == null) return targetMissing(rel);
  const masked = maskedSourceFor(root, rel);
  const violations = [];
  for (const fn of ['open', 'succeed', 'reset']) {
    const span = findFunctionSpan(masked, `\\bfunction\\s+${fn}\\s*\\(|\\b${fn}\\s*\\([^)]*\\)\\s*\\{`);
    if (!span) return targetMissing(`${rel}::${fn}`);
    const body = masked.slice(span.start, span.end);
    if (!/\blog\s*\(/.test(body) || !/\brecord\s*\(/.test(body)) {
      violations.push(`${fn}: state transition without both log( and record(`);
    }
  }
  return { violations };
}

// ---------------------------------------------------------------------------
// Flag style: new CTM_APPROVAL_* env flags read in the delivery files
// must have a lib/feature-manifest.js entry. (Scoped to manifest presence,
// not the `=== '1'`-vs-`!== '0'` gating literal — every pre-existing approval
// flag in this codebase already uses `!== '0'`, so a literal `=== '1'`
// requirement would flag the whole file; the manifest-entry check is the
// part of L-8 this task can enforce without relitigating that convention.)
// ---------------------------------------------------------------------------

const L8_SCAN_FILES = [
  'approval-agent.js',
  'lib/pty-approval-scheduler.js',
  'lib/approval-broker.js',
  'lib/headless-term-service.js',
  'lib/approval-admission.js',
];

function ruleL8(root) {
  const manifestRel = 'lib/feature-manifest.js';
  const manifestSource = readSource(root, manifestRel);
  if (manifestSource == null) return targetMissing(manifestRel);
  const violations = [];
  const flagRe = /process\.env\.(CTM_APPROVAL_[A-Z0-9_]+)/g;
  const seen = new Set();
  for (const rel of L8_SCAN_FILES) {
    const source = readSource(root, rel);
    if (source == null) continue;
    let m;
    flagRe.lastIndex = 0;
    while ((m = flagRe.exec(source))) seen.add(m[1]);
  }
  for (const flag of seen) {
    if (!new RegExp(`env:\\s*['"]${flag}['"]`).test(manifestSource)) {
      violations.push(`${flag}: no lib/feature-manifest.js entry`);
    }
  }
  return { violations };
}

// ---------------------------------------------------------------------------
// Single spend point: the breaker's `allow(` (the token-SPENDING call —
// `peek(` is exempt everywhere) must appear in exactly one place across the
// whole delivery surface: lib/pty-approval-scheduler.js's sampleEvidence;
// approval-agent.js, server/approvals.js, server.js, and every other
// lib/**/*.js file must have ZERO occurrences — a second spend point anywhere
// (a pre-check before scheduling, a rescue-lane shortcut, …) is exactly the
// livelock this rule prevents: local bookkeeping rejections burning a bucket
// token meant to be spent only when the terminal mirror is actually consulted.
// ---------------------------------------------------------------------------

const L9_ALLOW_RE = /\b(?:_approvalBreaker|breaker)\.allow\(/g;
const L9_SOLE_SPENDER = 'lib/pty-approval-scheduler.js';

function ruleL9(root) {
  const source = readSource(root, L9_SOLE_SPENDER);
  if (source == null) return targetMissing(L9_SOLE_SPENDER);
  const violations = [];

  const schedulerMasked = maskedSourceFor(root, L9_SOLE_SPENDER);
  const schedulerMatches = schedulerMasked.match(L9_ALLOW_RE) || [];
  if (schedulerMatches.length === 0) {
    violations.push(`${L9_SOLE_SPENDER}: no allow( spend found — the single spend point is missing`);
  } else if (schedulerMatches.length > 1) {
    violations.push(`${L9_SOLE_SPENDER}: ${schedulerMatches.length} allow( calls — exactly one is allowed`);
  }

  const otherFiles = [
    'approval-agent.js',
    'server/approvals.js',
    'server.js',
    ...walkJsFiles(root, {
      excludeDirNames: new Set(['node_modules', '.git']),
      excludeRelPrefixes: [],
    }).filter(rel => rel.startsWith('lib/') && rel !== L9_SOLE_SPENDER),
  ];
  const seen = new Set();
  for (const rel of otherFiles) {
    if (seen.has(rel)) continue;
    seen.add(rel);
    const masked = maskedSourceFor(root, rel);
    if (masked == null) continue; // e.g. server.js/approval-agent.js absent at a materialized base — not this rule's concern
    const matches = masked.match(L9_ALLOW_RE) || [];
    if (matches.length > 0) violations.push(`${rel}: ${matches.length} allow( spend(s) outside the single spend point (${L9_SOLE_SPENDER})`);
  }
  return { violations };
}

// ---------------------------------------------------------------------------
// No literal footer anchors: a regex literal that both mentions the
// footer text "Press enter to confirm" AND is `$`-anchored (`\s*$/`) is
// exactly the host-skew trap the terminal-identity work fixes — a
// footer that never lands on the last line (wrapped, trailing chrome, a
// sub-agent-thread footer) silently fails to match forever. Scoped to the
// files that parse/detect provider prompts.
// ---------------------------------------------------------------------------

const L10_SCAN_DIRS_OR_FILES = ['lib', 'approval-agent.js', 'providers', 'workers/state-detectors'];

function ruleL10(root) {
  const violations = [];
  const files = [];
  for (const entry of L10_SCAN_DIRS_OR_FILES) {
    const full = path.join(root, entry);
    let st;
    try { st = fs.statSync(full); } catch { continue; }
    if (st.isDirectory()) {
      files.push(...walkJsFiles(root, { excludeDirNames: new Set(['node_modules', '.git']), excludeRelPrefixes: [] })
        .filter(rel => rel === entry || rel.startsWith(`${entry}/`)));
    } else {
      files.push(entry);
    }
  }
  const seen = new Set();
  // Matches a /regex literal/ body containing "Press enter to confirm" that
  // ends with a `$`-anchor immediately before its closing delimiter (allowing
  // flags after), optionally preceded by `\s*` (the exact anchoring shape
  // that requires the footer to be the LAST thing on the line/string).
  const anchoredFooterRe = /\/[^/\n]*Press enter to confirm[^/\n]*\\s\*\$\/[a-z]*/;
  for (const rel of files) {
    if (seen.has(rel)) continue;
    seen.add(rel);
    const source = readSource(root, rel);
    if (source == null) continue;
    const stripped = stripComments(source);
    if (anchoredFooterRe.test(stripped)) {
      violations.push(`${rel}: a $-anchored "Press enter to confirm" regex literal`);
    }
  }
  return { violations };
}

// ---------------------------------------------------------------------------
// Runner / CLI
// ---------------------------------------------------------------------------

const RULES = {
  'L-1': ruleL1,
  'L-2': ruleL2,
  'L-3': ruleL3,
  'L-4': ruleL4,
  'L-5': ruleL5,
  'L-6': ruleL6,
  'L-7': ruleL7,
  'L-8': ruleL8,
  'L-9': ruleL9,
  'L-10': ruleL10,
};

function runRules(root) {
  const results = {};
  for (const [id, fn] of Object.entries(RULES)) {
    let outcome;
    try {
      outcome = fn(root);
    } catch (error) {
      outcome = { error: error.message };
    }
    if (outcome.missing) {
      results[id] = { id, red: true, code: 'RULE_TARGET_MISSING', target: outcome.target };
    } else if (outcome.error) {
      results[id] = { id, red: true, code: 'RULE_ERROR', error: outcome.error };
    } else {
      const violations = outcome.violations || [];
      results[id] = { id, red: violations.length > 0, violations };
      // Surface the per-function breakdown too (byFunction), so --json
      // consumers can see handleApprovalCheck vs
      // handleApprovalRescueCandidate's remaining findings independently.
      if (outcome.byFunction) results[id].byFunction = outcome.byFunction;
    }
  }
  return results;
}

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function evaluate(results, expectRed) {
  const problems = [];
  for (const [id, res] of Object.entries(results)) {
    const expected = expectRed.has(id);
    if (res.red && !expected) problems.push(`${id}: unexpected RED${res.code ? ` (${res.code})` : ''}`);
    if (!res.red && expected) problems.push(`${id}: expected RED but GREEN — remove it from --expect-red`);
  }
  return problems;
}

function main() {
  const args = process.argv.slice(2);
  const rootArg = option(args, '--root');
  const root = rootArg ? path.resolve(rootArg) : path.resolve(__dirname, '..');
  const expectRedArg = option(args, '--expect-red');
  const expectRed = new Set(expectRedArg ? expectRedArg.split(',').map(s => s.trim()).filter(Boolean) : []);
  const asJson = args.includes('--json');

  const results = runRules(root);
  const problems = evaluate(results, expectRed);

  if (asJson) {
    process.stdout.write(`${JSON.stringify({ results, expectRed: [...expectRed], problems }, null, 2)}\n`);
  } else {
    for (const [id, res] of Object.entries(results)) {
      const count = res.violations ? res.violations.length : 0;
      const suffix = res.red ? (res.code ? ` (${res.code}${res.target ? `: ${res.target}` : ''})` : ` (${count} finding(s))`) : '';
      process.stdout.write(`[approval-delivery-truth-lint] ${id}: ${res.red ? 'RED' : 'green'}${suffix}\n`);
    }
    if (problems.length) {
      process.stderr.write('[approval-delivery-truth-lint] failed\n');
      for (const problem of problems) process.stderr.write(`  - ${problem}\n`);
    } else {
      process.stdout.write('[approval-delivery-truth-lint] ok\n');
    }
  }

  if (problems.length) process.exitCode = 1;
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[approval-delivery-truth-lint] ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  RULES,
  runRules,
  evaluate,
  findFunctionSpan,
  valueSpansAfterKey,
  L2_BANNED_IDENTIFIERS,
  L5_DELIVERY_FILES,
};
