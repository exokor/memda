'use strict';

// Helpers extracted from tests/session-input-server-wiring.test.js so the test
// file stays under the file-size cap. Moved verbatim.

// The scanner behind the test below. Finds every CALL (not the
// function's own declaration) to `_recordRuntimeInputOutcome(` and `_dropDeferredRuntimeInputs(`
// in `source`, and returns a list of violation strings (empty = clean). No nested parens ever
// appear in a real call's argument list here (checked below against the live source), so a
// non-greedy `\(...\)` match closes at the true end of each call.
function scanRuntimeInputOutcomeCalls(source, { refusalReasons, namedReasonVars, skipRanges = [] }) {
  const violations = [];
  const isDeclaration = (prefix) => /\bfunction\s*$/.test(prefix);
  const isSkipped = (index) => skipRanges.some(([s, e]) => index >= s && index < e);
  const classifyReason = (raw) => {
    const s = raw.trim();
    if (/^'[^']*'$/.test(s)) {
      const literal = s.slice(1, -1);
      return refusalReasons.includes(literal) || literal.startsWith('terminal_input_');
    }
    if (/^`terminal_input_\$\{[^}]+\}`$/.test(s)) return true;
    return Object.prototype.hasOwnProperty.call(namedReasonVars, s);
  };

  const outcomeRe = /_recordRuntimeInputOutcome\(([\s\S]*?)\)/g;
  let m;
  while ((m = outcomeRe.exec(source))) {
    const lineStart = source.lastIndexOf('\n', m.index) + 1;
    const prefix = source.slice(lineStart, m.index);
    if (isDeclaration(prefix) || isSkipped(m.index)) continue;
    const args = m[1].split(',').map((a) => a.trim()).filter((a) => a.length > 0);
    const outcomeArg = args[2];
    const outcomeMatch = outcomeArg && /^'(written|refused|dedup)'$/.exec(outcomeArg);
    if (!outcomeMatch) {
      violations.push(`_recordRuntimeInputOutcome at offset ${m.index}: outcome argument '${outcomeArg}' is not a written/refused/dedup string literal`);
      continue;
    }
    if (outcomeMatch[1] === 'refused') {
      const reasonArg = args[3];
      if (!reasonArg || !classifyReason(reasonArg)) {
        violations.push(`_recordRuntimeInputOutcome at offset ${m.index}: refused reason '${reasonArg}' is not a REFUSAL_REASONS literal, a terminal_input_\${...} template, or an enumerated named variable`);
      }
    }
  }

  const dropRe = /_dropDeferredRuntimeInputs\(([\s\S]*?)\)/g;
  while ((m = dropRe.exec(source))) {
    const lineStart = source.lastIndexOf('\n', m.index) + 1;
    const prefix = source.slice(lineStart, m.index);
    if (isDeclaration(prefix) || isSkipped(m.index)) continue;
    const args = m[1].split(',').map((a) => a.trim()).filter((a) => a.length > 0);
    const reasonArg = args[2];
    if (!reasonArg || !classifyReason(reasonArg)) {
      violations.push(`_dropDeferredRuntimeInputs at offset ${m.index}: reason '${reasonArg}' is not a REFUSAL_REASONS literal, a terminal_input_\${...} template, or an enumerated named variable`);
    }
  }

  return violations;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

module.exports = { scanRuntimeInputOutcomeCalls, mulberry32 };
