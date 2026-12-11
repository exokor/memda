'use strict';

// Reads a failed TAP row's cause out of raw node:test output. Moved verbatim out of
// tools/test-runner-adapter.js (at its file-size freeze), which re-exports extractFailureMessage.

// A suite row's own `error:` in node:test TAP is only ever this wrapper text --
// the leaf cause lives in the subtest block printed ABOVE the suite's own row.
const SUBTESTS_FAILED_ERROR = /^\d+ subtests? failed$/;

// The TAP YAML `error:`/`message:` value that belongs to the `not ok` row at
// `rowIndex`, or null when the row carries no such field. Factored out so a suite
// row and the leaf row nested inside it are read exactly the same way.
function tapRowErrorMessage(lines, rowIndex) {
  for (let i = rowIndex + 1; i < lines.length && i < rowIndex + 80; i += 1) {
    if (/^\s*(?:not )?ok \d+ - /.test(lines[i])) break; // next TAP result: stop
    const match = lines[i].match(/^(\s*)(?:error|message):\s*(.+?)\s*$/);
    if (!match) continue;
    // A multi-line message is a YAML block scalar (`error: |-`): the text is the
    // deeper-indented lines that follow, not the `|-` indicator itself.
    if (/^[|>][+-]?$/.test(match[2])) {
      const body = [];
      for (let j = i + 1; j < lines.length && body.length < 4; j += 1) {
        const indent = lines[j].match(/^\s*/)[0].length;
        if (lines[j].trim() && indent <= match[1].length) break;
        if (lines[j].trim()) body.push(lines[j].trim());
      }
      if (body.length) return body.join(' ');
      continue;
    }
    return match[2].replace(/^['"]|['"]$/g, '');
  }
  return null;
}

// node:test prints a suite's subtests BEFORE the suite's own
// `not ok N - <suite>` line, each inside a `# Subtest: <name>` block at greater
// indentation, while the suite row itself only ever says `'<N> subtests failed'`.
// The store therefore never recorded WHY a suite failed. Return the first failing
// LEAF of the suite's own subtest block (the lines above its row that are indented
// deeper than it) as { name, error }; a nested suite row recurses into its own
// block rather than being reported as a leaf. null when the block holds no failing
// row (then the caller keeps the suite's own error).
//
// The block start is found by INDENTATION, not by requiring the `# Subtest: <name>`
// header to be present: the launcher hands this function failureBlocksFromTap()'s
// text, which begins at the first `not ok` line and therefore omits the header
// that precedes it.
function firstFailingLeafInSubtestBlock(lines, rowIndex) {
  const rowIndent = lines[rowIndex].match(/^\s*/)[0].length;
  const indentOf = (line) => line.match(/^\s*/)[0].length;
  let start = 0;
  for (let i = rowIndex - 1; i >= 0; i -= 1) {
    if (!lines[i].trim()) continue; // a blank line never ends a block
    const header = lines[i].match(/^(\s*)# Subtest: /);
    if (header && header[1].length < rowIndent) break; // an enclosing block's header
    if (indentOf(lines[i]) <= rowIndent) { start = i + 1; break; } // the previous result at this level
  }
  for (let i = start; i < rowIndex; i += 1) {
    const match = lines[i].match(/^(\s*)not ok \d+ - (.+?)\s*$/);
    if (!match || indentOf(lines[i]) <= rowIndent) continue; // shallower rows are siblings, not this block's leaves
    const name = match[2];
    const error = tapRowErrorMessage(lines, i);
    if (error && SUBTESTS_FAILED_ERROR.test(error)) {
      const nested = firstFailingLeafInSubtestBlock(lines, i);
      if (nested) return nested; // a nested suite is a wrapper, never a leaf
      continue;
    }
    return { name, error };
  }
  return null;
}

// Pulls the first failed test's TAP YAML `error:`/`message:` field out of a raw
// TAP attempt output. Falls back to null (caller falls back to the test title)
// when no such field is found (e.g. the failure has no YAML block at all).
function extractFailureMessage(output, testName) {
  const lines = String(output || '').split('\n');
  const escaped = String(testName || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // the name terminator is a lookahead, never `\b` -- a test or suite
  // name that ENDS in a non-word character (e.g. `decideApproval (shared
  // auto-approver)`) has no word boundary after it, so `\b` never matched its row
  // and failureTextFor silently stored the NAME as the failure text. `(?=\s|$)`
  // still refuses a name that is merely a PREFIX of another result's name.
  const notOkPattern = new RegExp(`^\\s*not ok \\d+ - ${escaped}(?=\\s|$)`);
  let idx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (notOkPattern.test(lines[i])) { idx = i; break; }
  }
  if (idx === -1) return null;
  const rowError = tapRowErrorMessage(lines, idx);
  // a suite row's own error is only `'N subtests failed'` -- return the
  // leaf that actually broke instead of the wrapper.
  if (rowError && SUBTESTS_FAILED_ERROR.test(rowError)) {
    const leaf = firstFailingLeafInSubtestBlock(lines, idx);
    if (leaf) return leaf.error ? `${leaf.name}: ${leaf.error}` : leaf.name;
  }
  return rowError;
}

module.exports = { extractFailureMessage, tapRowErrorMessage, firstFailingLeafInSubtestBlock };
