#!/usr/bin/env node
'use strict';

// unit-collision lint.
//
// Fails non-zero if the lifecycle chip's time (age) slot can emit a memory
// token. Concretely: `sessionLifecycleChipHtml()` in public/index.html builds
// its `label` variable in two places — the age slot (`parked · 9h`,
// `deferred · 3m`, plain `live`/`now`/`Nh`/`Nd`/`—`) and, separately, an
// appended rollout-size suffix (` · 512M`) that legitimately calls
// `_lifecycleCompactMemory()`. active-session-collapse.test.js pinned a
// real regression where those two slots collided and a memory megabyte value
// ('1007M') rendered where an idle-minute count was expected. This lint is a
// cheap, fast static tripwire for the same class of bug: it fails if
// `_lifecycleCompactMemory(` ever appears on a `label = ...` assignment line
// (the age-slot assignments) inside `sessionLifecycleChipHtml`.
//
// STALE-FAILURE MODE (read before trusting a green run): this is a
// name-based grep over `label` and `_lifecycleCompactMemory`. Renaming either
// identifier, or moving the memory value through an intermediate variable
// before assigning it to `label`, defeats this check silently — it will keep
// passing while the underlying unit-collision bug comes back. It is not a
// semantic guarantee. The real backstops that catch the *output* regardless
// of internal naming are:
//   - The shown==sorted gate (active-session-collapse.test.js)
//   - Render assertions (active-session-collapse.test.js), which
//     render the chip and assert on the actual HTML text, not on identifiers.
// Keep this lint as a fast first signal, not as the only line of defense.

const fs = require('node:fs');
const path = require('node:path');

const FUNCTION_NAME = 'sessionLifecycleChipHtml';
const FORBIDDEN_CALL = '_lifecycleCompactMemory';

function extractFunctionBody(source, functionName) {
  const marker = `function ${functionName}(`;
  const start = source.indexOf(marker);
  if (start < 0) return null;
  const openBrace = source.indexOf('{', start);
  if (openBrace < 0) return null;

  let depth = 0;
  for (let cursor = openBrace; cursor < source.length; cursor += 1) {
    const ch = source[cursor];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, cursor + 1);
    }
  }
  return null; // unterminated — treat as not-found rather than throwing
}

function findViolations(functionBody) {
  if (!functionBody) return null; // signals "function not found" to the caller
  const violations = [];
  const lines = functionBody.split('\n');
  const labelAssignmentPattern = /\blabel\s*[+]?=[^=]/;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (labelAssignmentPattern.test(line) && line.includes(FORBIDDEN_CALL)) {
      violations.push({ lineInFunction: i + 1, text: line.trim() });
    }
  }
  return violations;
}

function run(indexHtmlPath) {
  const source = fs.readFileSync(indexHtmlPath, 'utf8');
  const body = extractFunctionBody(source, FUNCTION_NAME);
  if (body === null) {
    return {
      ok: false,
      output: `sidebar-age-unit-lint: could not find function ${FUNCTION_NAME}() in ${indexHtmlPath} — ` +
        `treat as a lint failure (the function may have been renamed or removed; update this lint or confirm the sidebar age slot is still guarded elsewhere).`,
    };
  }
  const violations = findViolations(body);
  if (violations.length) {
    const detail = violations.map(v => `  function-local line ${v.lineInFunction}: ${v.text}`).join('\n');
    return {
      ok: false,
      output: `sidebar-age-unit-lint: FAILED — ${FORBIDDEN_CALL}( appears in a label assignment inside ` +
        `${FUNCTION_NAME}(), which means the age slot can emit a memory-formatted token:\n${detail}`,
    };
  }
  return { ok: true, output: `sidebar-age-unit-lint: passed (${FUNCTION_NAME} age slot never calls ${FORBIDDEN_CALL})` };
}

if (require.main === module) {
  const indexHtmlPath = path.resolve(__dirname, '..', 'public', 'index.html');
  const result = run(indexHtmlPath);
  const writer = result.ok ? console.log : console.error;
  writer(result.output);
  if (!result.ok) process.exitCode = 1;
}

module.exports = { run, extractFunctionBody, findViolations, FUNCTION_NAME, FORBIDDEN_CALL };
