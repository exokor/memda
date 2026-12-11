#!/usr/bin/env node
'use strict';

// The enforcement gate for "absence is never an assertion" and
// "provenance CLASS bounds use".
//
// The defect this gate exists for: coding/goal/verification-outcome.js used
// to report "no verifier was found for this project" as `{ reason:
// 'no_verifier', pass: false }` — turning the ABSENCE of a verifier into a
// FAILURE verdict, when absence of evidence is not evidence of failure. The
// same shape of bug recurred as `outcome: candidate.outcomeStatus || ...  ||
// 'verified'` (coding/action-memory-policy.js) and as the literal 'unknown'
// living inside action-memory-store.js's POSITIVE_OUTCOMES set — both cases
// where a missing/unset verdict silently became an asserted one via a `||`
// fallback or set membership.
//
// METHOD: this repo has no AST tooling and none is added here (matching
// tools/silent-catch-lint.js and bin/zero-work-verdict-lint.js). Detection is
// text-level: mask out comments/strings/regex literals with
// tools/lib/lint-mask.js (preserves byte offsets and newlines, so line numbers and
// brace positions stay correct), then use brace-matched extraction — never
// raw line-grep — to find object/array/Set literal spans, and restrict
// property/element regexes to depth-1 content of that span (nested spans are
// blanked out) so an unrelated nested object can never be mistaken for a
// sibling property of the span under test.
//
// 🚨 Stale = permissive is the failure mode this gate must not have. Every
// watched file's existence is asserted and every symbol this file
// depends on locating (PLAIN_BLOCKERS, POSITIVE_OUTCOMES, the `no_verifier`
// reason literal, the writeVerificationBlock definition) must be found by
// name — failure to locate any of them is a FAILURE, not a silent pass.

const fs = require('node:fs');
const path = require('node:path');
const { maskNonCode, stripComments } = require('../../../tools/lib/lint-mask');

const REPO_ROOT = path.resolve(__dirname, '..');

// Verdict vocabulary: no `||` fallback anywhere in coding/ may name one
// of these words as the value it falls back to. A `||` fallback exists
// specifically to paper over a missing/falsy left-hand value — naming a
// verdict there means "if we don't know, assert this anyway", which is
// exactly the class of bug this gate polices. List is deliberately the
// verdict/outcome vocabulary this codebase actually uses, not
// every English word that could describe a result.
const VERDICT_VOCABULARY = [
  'verified',
  'verified_passed',
  'succeeded',
  'applied',
  'passed',
  'failed',
  'blocked',
];

const WATCHED_FILES = [
  'coding/goal/verification-outcome.js',
  'coding/finalization-service.js',
  'coding/action-memory-policy.js',
  'coding/action-memory-store.js',
];

const SCAN_ROOT_REL = 'coding';

function matchingDelimiter(source, openIndex, openChar, closeChar) {
  let depth = 0;
  for (let index = openIndex; index < source.length; index += 1) {
    if (source[index] === openChar) depth += 1;
    else if (source[index] === closeChar) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function lineStarts(source) {
  const starts = [0];
  for (let index = 0; index < source.length; index += 1) {
    if (source.charCodeAt(index) === 10) starts.push(index + 1);
  }
  return starts;
}

function lineNumber(starts, index) {
  let low = 0;
  let high = starts.length;
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    if (starts[middle] <= index) low = middle;
    else high = middle;
  }
  return low + 1;
}

// Given a brace/bracket-matched span [openIndex, closeIndex] (inclusive),
// return the RAW source text for that span but with everything at nesting
// depth > 1 blanked out (spaces, newlines preserved). This lets property/
// element regexes see only the span's own immediate (depth-1) members, so a
// nested object/array can never be mistaken for a sibling property of the
// span under test. `masked` must be the maskNonCode() rendering of `source`
// (same length, same offsets) so string/comment content never perturbs
// depth-tracking.
function shallowSpan(source, masked, openIndex, closeIndex, openChar, closeChar) {
  const chars = [];
  let depth = 0;
  for (let index = openIndex; index <= closeIndex; index += 1) {
    const maskedChar = masked[index];
    let visible;
    if (maskedChar === openChar) {
      depth += 1;
      visible = depth === 1;
    } else if (maskedChar === closeChar) {
      visible = depth === 1;
      depth -= 1;
    } else {
      visible = depth === 1;
    }
    const raw = source[index];
    chars.push(visible ? raw : (raw === '\n' ? '\n' : ' '));
  }
  return chars.join('');
}

function requireFile(rel) {
  const full = path.join(REPO_ROOT, rel);
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
    throw new Error(`watched file is missing: ${rel} (target moved/renamed — this gate must fail, not silently pass)`);
  }
  return full;
}

function readWatched(rel) {
  const full = requireFile(rel);
  const source = fs.readFileSync(full, 'utf8');
  return { rel, full, source, masked: maskNonCode(source), starts: lineStarts(source) };
}

// --- Check 1a: coding/goal/verification-outcome.js polarity -----------

// Finds every `{ ... }` span in the masked source and, for each, checks the
// span's own (depth-1, shallow) content for the specific pairing
// `reason: 'no_verifier'` + `pass: false`. This is the original bug: a
// missing verifier reported as a failure.
function checkVerificationOutcomePolarity(file) {
  const failures = [];
  let sawNoVerifierReasonLiteral = false;
  const bracePattern = /\{/g;
  let match;
  while ((match = bracePattern.exec(file.masked))) {
    const openIndex = match.index;
    const closeIndex = matchingDelimiter(file.masked, openIndex, '{', '}');
    if (closeIndex < 0) continue;
    const shallow = shallowSpan(file.source, file.masked, openIndex, closeIndex, '{', '}');
    const shallowMasked = shallowSpan(file.masked, file.masked, openIndex, closeIndex, '{', '}');
    const reasonMatch = shallow.match(/\breason\s*:\s*(['"])([^'"]*)\1/);
    if (reasonMatch && reasonMatch[2] === 'no_verifier') sawNoVerifierReasonLiteral = true;
    const hasNoVerifierReason = Boolean(reasonMatch && reasonMatch[2] === 'no_verifier');
    const hasPassFalse = /\bpass\s*:\s*false\b/.test(shallowMasked);
    if (hasNoVerifierReason && hasPassFalse) {
      const line = lineNumber(file.starts, openIndex);
      failures.push(
        `${file.rel}:${line}: object literal pairs reason:'no_verifier' with pass:false — `
        + `a missing verifier must never be reported as a failure. Literal: `
        + `${shallow.replace(/\s+/g, ' ').trim().slice(0, 160)}`
      );
    }
  }
  if (!sawNoVerifierReasonLiteral) {
    throw new Error(
      `${file.rel}: could not locate any reason:'no_verifier' literal at all — the check target has moved `
      + `or been renamed. Anti-vacuity: this is a FAILURE, not a pass.`
    );
  }
  return failures;
}

// --- Check 1b: coding/finalization-service.js PLAIN_BLOCKERS ----------

function checkPlainBlockersNoVerificationUnavailable(file) {
  const declPattern = /\bPLAIN_BLOCKERS\s*=\s*Object\.freeze\s*\(\s*\{/;
  const declMatch = file.masked.match(declPattern);
  if (!declMatch) {
    throw new Error(
      `${file.rel}: could not locate "const PLAIN_BLOCKERS = Object.freeze({" — the symbol has moved, been `
      + `renamed, or changed shape. Anti-vacuity: this is a FAILURE, not a pass.`
    );
  }
  const openIndex = declMatch.index + declMatch[0].length - 1;
  const closeIndex = matchingDelimiter(file.masked, openIndex, '{', '}');
  if (closeIndex < 0) {
    throw new Error(`${file.rel}: PLAIN_BLOCKERS object literal is unterminated (unbalanced braces).`);
  }
  const shallowMasked = shallowSpan(file.masked, file.masked, openIndex, closeIndex, '{', '}');
  const keyCount = (shallowMasked.match(/[A-Za-z_$][\w$]*\s*:/g) || []).length;
  if (keyCount === 0) {
    throw new Error(`${file.rel}: PLAIN_BLOCKERS resolved to zero keys — anti-vacuity failure, not a pass.`);
  }
  const failures = [];
  if (/\bverification_unavailable\s*:/.test(shallowMasked)) {
    const idx = openIndex + shallowMasked.indexOf('verification_unavailable');
    const line = lineNumber(file.starts, idx);
    failures.push(
      `${file.rel}:${line}: PLAIN_BLOCKERS has a 'verification_unavailable' key — this is the retired `
      + `reason name; unresolved verification evidence must use 'verification_evidence_unusable' `
      + `(a real failure) never a bare "unavailable" stand-in for absence.`
    );
  }
  return failures;
}

// --- Check 1c: general — no `||` fallback may name a verdict ------

function checkNoVerdictFallback(files) {
  const failures = [];
  const vocabAlternation = VERDICT_VOCABULARY.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  // stripComments (not maskNonCode) so string literal CONTENT stays visible —
  // we need to read the actual word inside the quotes following `||`.
  const pattern = new RegExp(`\\|\\|\\s*(['"])(${vocabAlternation})\\1\\b`, 'g');
  for (const file of files) {
    const stripped = stripComments(file.source);
    const starts = lineStarts(file.source);
    let match;
    pattern.lastIndex = 0;
    while ((match = pattern.exec(stripped))) {
      const line = lineNumber(starts, match.index);
      const contextStart = Math.max(0, match.index - 60);
      const literal = file.source.slice(contextStart, match.index + match[0].length).replace(/\s+/g, ' ').trim();
      failures.push(
        `${file.rel}:${line}: \`||\` fallback names verdict '${match[2]}' — a fallback exists to paper over a `
        + `missing value; naming a verdict there asserts a result nothing actually observed. Context: …${literal}`
      );
    }
  }
  return failures;
}

// --- Check 1d: action-memory-store.js POSITIVE_OUTCOMES ---------------

function checkPositiveOutcomesNoAbsenceWord(file) {
  const declPattern = /\bPOSITIVE_OUTCOMES\s*=\s*new Set\s*\(\s*\[/;
  const declMatch = file.masked.match(declPattern);
  if (!declMatch) {
    throw new Error(
      `${file.rel}: could not locate "const POSITIVE_OUTCOMES = new Set([" — the symbol has moved, been `
      + `renamed, or changed shape. Anti-vacuity: this is a FAILURE, not a pass.`
    );
  }
  const openIndex = declMatch.index + declMatch[0].length - 1;
  const closeIndex = matchingDelimiter(file.masked, openIndex, '[', ']');
  if (closeIndex < 0) {
    throw new Error(`${file.rel}: POSITIVE_OUTCOMES array literal is unterminated (unbalanced brackets).`);
  }
  const shallowRaw = shallowSpan(file.source, file.masked, openIndex, closeIndex, '[', ']');
  const elements = [...shallowRaw.matchAll(/(['"])([^'"]*)\1/g)].map((m) => m[2]);
  if (elements.length === 0) {
    throw new Error(`${file.rel}: POSITIVE_OUTCOMES resolved to zero elements — anti-vacuity failure, not a pass.`);
  }
  const failures = [];
  // 'unknown' is the documented historical offender: an absence/neutral
  // marker that was, at one point, treated as a positive outcome.
  if (elements.includes('unknown')) {
    const line = lineNumber(file.starts, openIndex);
    failures.push(
      `${file.rel}:${line}: POSITIVE_OUTCOMES contains 'unknown' — an absence marker must never be treated as `
      + `a positive verdict. Elements: ${elements.join(', ')}`
    );
  }
  return failures;
}

// --- Check 2: provenance reaching writeVerificationBlock ----------
//
// The writer (coding/agents-md-writer.js) already throws a TypeError if any
// entry lacks provenance — that is the runtime backstop. This check only
// tries to catch it earlier, statically, at every call site outside the
// writer's own definition/tests. Conservative by design: if a call site's
// `entries` cannot be proven (as an inline array literal where every object
// element carries a non-null `provenance` key) to satisfy the contract, that
// is reported as a failure rather than silently assumed safe — matching the
// runtime throw's own default-deny posture.
function checkProvenanceReachesWriter(files) {
  const failures = [];
  let callSites = 0;
  const callPattern = /\bwriteVerificationBlock\s*\(/g;
  for (const file of files) {
    if (file.rel === 'coding/agents-md-writer.js') continue; // definition file, not a call site
    let match;
    callPattern.lastIndex = 0;
    while ((match = callPattern.exec(file.masked))) {
      callSites += 1;
      const openParen = match.index + match[0].length - 1;
      const closeParen = matchingDelimiter(file.masked, openParen, '(', ')');
      const line = lineNumber(file.starts, match.index);
      if (closeParen < 0) {
        failures.push(`${file.rel}:${line}: writeVerificationBlock( call has unbalanced parens — cannot verify provenance statically.`);
        continue;
      }
      const argsShallow = shallowSpan(file.masked, file.masked, openParen, closeParen, '(', ')');
      const entriesKeyMatch = argsShallow.match(/\bentries\s*:\s*/);
      if (!entriesKeyMatch) {
        failures.push(
          `${file.rel}:${line}: writeVerificationBlock(...) call does not pass an inline "entries:" property — `
          + `cannot statically prove every entry carries non-null provenance (backstop only fires at runtime).`
        );
        continue;
      }
      const entriesValueStart = openParen + entriesKeyMatch.index + entriesKeyMatch[0].length;
      // Skip whitespace in the REAL masked source (not the shallow view,
      // which has depth>1 content blanked but depth<=1 whitespace intact —
      // entriesValueStart is depth-1 so this is safe) to find the literal.
      let cursor = entriesValueStart;
      while (/\s/.test(file.masked[cursor] || '')) cursor += 1;
      if (file.masked[cursor] !== '[') {
        failures.push(
          `${file.rel}:${line}: writeVerificationBlock(...) "entries" is not an inline array literal — `
          + `cannot statically prove every entry carries non-null provenance.`
        );
        continue;
      }
      const arrayClose = matchingDelimiter(file.masked, cursor, '[', ']');
      if (arrayClose < 0) {
        failures.push(`${file.rel}:${line}: writeVerificationBlock(...) "entries" array literal is unterminated.`);
        continue;
      }
      const arrayShallow = shallowSpan(file.masked, file.masked, cursor, arrayClose, '[', ']');
      const objectOpens = [...arrayShallow.matchAll(/\{/g)];
      if (objectOpens.length === 0) {
        failures.push(`${file.rel}:${line}: writeVerificationBlock(...) "entries" array literal has no object elements.`);
        continue;
      }
      for (const objectOpen of objectOpens) {
        const absoluteOpen = cursor + objectOpen.index;
        const absoluteClose = matchingDelimiter(file.masked, absoluteOpen, '{', '}');
        if (absoluteClose < 0) continue;
        const entryShallow = shallowSpan(file.masked, file.masked, absoluteOpen, absoluteClose, '{', '}');
        const hasProvenance = /\bprovenance\s*:\s*/.test(entryShallow) && !/\bprovenance\s*:\s*null\b/.test(entryShallow);
        if (!hasProvenance) {
          const entryLine = lineNumber(file.starts, absoluteOpen);
          failures.push(
            `${file.rel}:${entryLine}: writeVerificationBlock(...) entry lacks a non-null "provenance" key — `
            + `the contract requires proof-of-execution on every entry reaching the writer.`
          );
        }
      }
    }
  }
  return { failures, callSites };
}

// --- file collection ---------------------------------------------------

function walkJsFiles(root, current = root, files = []) {
  for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    if (entry.name === 'tests') continue; // application source only, per this gate's scope
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) walkJsFiles(root, full, files);
    else if (entry.isFile() && full.endsWith('.js')) files.push(full);
  }
  return files;
}

function readScanFiles() {
  const root = path.join(REPO_ROOT, SCAN_ROOT_REL);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error(`scan root is missing: ${SCAN_ROOT_REL} (target moved/renamed — this gate must fail, not silently pass)`);
  }
  return walkJsFiles(root).map((full) => {
    const rel = path.relative(REPO_ROOT, full).replace(/\\/g, '/');
    const source = fs.readFileSync(full, 'utf8');
    return { rel, full, source, masked: maskNonCode(source), starts: lineStarts(source) };
  });
}

function main() {
  for (const rel of WATCHED_FILES) requireFile(rel);

  const verificationOutcome = readWatched('coding/goal/verification-outcome.js');
  const finalizationService = readWatched('coding/finalization-service.js');
  const actionMemoryStore = readWatched('coding/action-memory-store.js');
  const scanFiles = readScanFiles();

  const failures = [];
  failures.push(...checkVerificationOutcomePolarity(verificationOutcome));
  failures.push(...checkPlainBlockersNoVerificationUnavailable(finalizationService));
  failures.push(...checkPositiveOutcomesNoAbsenceWord(actionMemoryStore));
  failures.push(...checkNoVerdictFallback(scanFiles));
  const provenanceResult = checkProvenanceReachesWriter(scanFiles);
  failures.push(...provenanceResult.failures);

  if (failures.length) {
    process.stderr.write(`[verification-polarity-lint] failed\n  - ${failures.join('\n  - ')}\n`);
    process.exitCode = 1;
    return;
  }

  process.stdout.write(
    `[verification-polarity-lint] ok (${WATCHED_FILES.length} watched files present; `
    + `${scanFiles.length} files scanned under ${SCAN_ROOT_REL}/; `
    + `${provenanceResult.callSites} writeVerificationBlock call site(s) checked)\n`
  );
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[verification-polarity-lint] ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  shallowSpan,
  checkVerificationOutcomePolarity,
  checkPlainBlockersNoVerificationUnavailable,
  checkPositiveOutcomesNoAbsenceWord,
  checkNoVerdictFallback,
  checkProvenanceReachesWriter,
};
