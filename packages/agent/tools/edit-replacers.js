// packages/agent/tools/edit-replacers.js
// Ported from OpenCode (https://github.com/anomalyco/opencode)
// Source: packages/opencode/src/tool/edit.ts (689 lines)
// License: MIT
//
// 9-strategy replacer chain for fuzzy string replacement in files.
// Each replacer is a generator that yields candidate matches from
// most strict to most permissive. The replace() function tries them
// in order and uses the first unambiguous match.
'use strict';

// ── Similarity thresholds for BlockAnchorReplacer ──

const STRICT_SIMILARITY_THRESHOLD = 0.65;
const LEGACY_SINGLE_CANDIDATE_SIMILARITY_THRESHOLD = 0.0;
const LEGACY_MULTIPLE_CANDIDATES_SIMILARITY_THRESHOLD = 0.3;
const MAX_LINE_DELTA_RATIO = 0.25;

function editGuardsV2Enabled() {
  return process.env.MEMDA_CODING_EDIT_GUARDS_V2 !== '0';
}

function singleCandidateSimilarityThreshold() {
  return editGuardsV2Enabled() ? STRICT_SIMILARITY_THRESHOLD : LEGACY_SINGLE_CANDIDATE_SIMILARITY_THRESHOLD;
}

function multipleCandidatesSimilarityThreshold() {
  return editGuardsV2Enabled() ? STRICT_SIMILARITY_THRESHOLD : LEGACY_MULTIPLE_CANDIDATES_SIMILARITY_THRESHOLD;
}

// ── Levenshtein distance ──
// Ported from OpenCode edit.ts line 199

function levenshtein(a, b) {
  if (a === '' || b === '') return Math.max(a.length, b.length);
  const matrix = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)),
  );
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      matrix[i][j] = Math.min(matrix[i - 1][j] + 1, matrix[i][j - 1] + 1, matrix[i - 1][j - 1] + cost);
    }
  }
  return matrix[a.length][b.length];
}

// ── Line ending utilities ──

function normalizeLineEndings(text) {
  return text.replaceAll('\r\n', '\n');
}

function detectLineEnding(text) {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

function convertToLineEnding(text, ending) {
  if (ending === '\n') return text;
  return text.replaceAll('\n', '\r\n');
}

function stripBom(text) {
  return text && text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
}

function hasBom(text) {
  return Boolean(text) && text.charCodeAt(0) === 0xFEFF;
}

function lineDeltaTooLarge(expectedLines, actualLines) {
  if (!editGuardsV2Enabled()) return false;
  if (!expectedLines || !actualLines) return false;
  return Math.abs(actualLines - expectedLines) / expectedLines > MAX_LINE_DELTA_RATIO;
}

function similarityForMiddleLines(originalLines, searchLines, startLine, searchBlockSize, actualBlockSize) {
  let similarity = 0;
  const linesToCheck = Math.min(searchBlockSize - 2, actualBlockSize - 2);

  if (linesToCheck <= 0) return 1.0;

  for (let j = 1; j < searchBlockSize - 1 && j < actualBlockSize - 1; j++) {
    const originalLine = originalLines[startLine + j].trim();
    const searchLine = searchLines[j].trim();
    const maxLen = Math.max(originalLine.length, searchLine.length);
    if (maxLen === 0) {
      similarity += 1 / linesToCheck;
      continue;
    }
    const distance = levenshtein(originalLine, searchLine);
    similarity += (1 - distance / maxLen) / linesToCheck;
  }

  return similarity;
}

function isDisproportionateMatch(oldString, matched) {
  if (!editGuardsV2Enabled()) return false;
  const oldLines = String(oldString || '').split('\n').length;
  const matchedLines = String(matched || '').split('\n').length;
  const lineBlow = matchedLines > Math.max(oldLines + 3, oldLines * 2);
  const charBlow = String(matched || '').length > Math.max(String(oldString || '').length + 500, String(oldString || '').length * 4);
  return lineBlow || charBlow;
}

function assertReasonableMatch(oldString, matched, strategyName) {
  if (!isDisproportionateMatch(oldString, matched)) return;
  const err = new Error(
    'Edit match is disproportionately large; re-read the file and provide a more specific old_string with surrounding context.',
  );
  err.code = 'EDIT_DISPROPORTIONATE_MATCH';
  err.replacer = strategyName;
  throw err;
}

// ── Strategy 1: SimpleReplacer ──
// Exact match — current behavior. Ported from OpenCode edit.ts line 217.

function* SimpleReplacer(_content, find) {
  yield find;
}

// ── Strategy 2: LineTrimmedReplacer ──
// Trim each line before comparing. Ported from OpenCode edit.ts line 221.

function* LineTrimmedReplacer(content, find) {
  const originalLines = content.split('\n');
  const searchLines = find.split('\n');

  if (searchLines[searchLines.length - 1] === '') searchLines.pop();

  for (let i = 0; i <= originalLines.length - searchLines.length; i++) {
    let matches = true;
    for (let j = 0; j < searchLines.length; j++) {
      if (originalLines[i + j].trim() !== searchLines[j].trim()) {
        matches = false;
        break;
      }
    }
    if (matches) {
      let matchStartIndex = 0;
      for (let k = 0; k < i; k++) matchStartIndex += originalLines[k].length + 1;
      let matchEndIndex = matchStartIndex;
      for (let k = 0; k < searchLines.length; k++) {
        matchEndIndex += originalLines[i + k].length;
        if (k < searchLines.length - 1) matchEndIndex += 1;
      }
      yield content.substring(matchStartIndex, matchEndIndex);
    }
  }
}

// ── Strategy 3: BlockAnchorReplacer ──
// Match first/last lines, Levenshtein on middle. Ported from OpenCode edit.ts line 261.

function* BlockAnchorReplacer(content, find) {
  const originalLines = content.split('\n');
  const searchLines = find.split('\n');

  if (searchLines.length < 3) return;
  if (searchLines[searchLines.length - 1] === '') searchLines.pop();

  const firstLineSearch = searchLines[0].trim();
  const lastLineSearch = searchLines[searchLines.length - 1].trim();
  const searchBlockSize = searchLines.length;

  // Collect all candidate positions where both anchors match
  const candidates = [];
  for (let i = 0; i < originalLines.length; i++) {
    if (originalLines[i].trim() !== firstLineSearch) continue;
    for (let j = i + 2; j < originalLines.length; j++) {
      if (originalLines[j].trim() === lastLineSearch) {
        candidates.push({ startLine: i, endLine: j });
        break;
      }
    }
  }

  if (candidates.length === 0) return;

  // Helper: extract substring from line range
  function extractBlock(startLine, endLine) {
    let matchStartIndex = 0;
    for (let k = 0; k < startLine; k++) matchStartIndex += originalLines[k].length + 1;
    let matchEndIndex = matchStartIndex;
    for (let k = startLine; k <= endLine; k++) {
      matchEndIndex += originalLines[k].length;
      if (k < endLine) matchEndIndex += 1;
    }
    return content.substring(matchStartIndex, matchEndIndex);
  }

  if (candidates.length === 1) {
    const { startLine, endLine } = candidates[0];
    const actualBlockSize = endLine - startLine + 1;
    if (lineDeltaTooLarge(searchBlockSize, actualBlockSize)) {
      throw new Error(
        'BlockAnchor match line count differs by more than 25%; re-read the file and provide a more specific old_string.',
      );
    }
    const similarity = similarityForMiddleLines(originalLines, searchLines, startLine, searchBlockSize, actualBlockSize);

    if (similarity >= singleCandidateSimilarityThreshold()) {
      yield extractBlock(startLine, endLine);
    }
    return;
  }

  // Multiple candidates — pick best by similarity
  let bestMatch = null;
  let maxSimilarity = -1;

  for (const candidate of candidates) {
    const { startLine, endLine } = candidate;
    const actualBlockSize = endLine - startLine + 1;
    if (lineDeltaTooLarge(searchBlockSize, actualBlockSize)) continue;
    const similarity = similarityForMiddleLines(originalLines, searchLines, startLine, searchBlockSize, actualBlockSize);

    if (similarity > maxSimilarity) {
      maxSimilarity = similarity;
      bestMatch = candidate;
    }
  }

  if (maxSimilarity >= multipleCandidatesSimilarityThreshold() && bestMatch) {
    yield extractBlock(bestMatch.startLine, bestMatch.endLine);
  }
}

// ── Strategy 4: WhitespaceNormalizedReplacer ──
// Collapse all whitespace to single space. Ported from OpenCode edit.ts line 396.

function* WhitespaceNormalizedReplacer(content, find) {
  const normalizeWhitespace = (text) => text.replace(/\s+/g, ' ').trim();
  const normalizedFind = normalizeWhitespace(find);

  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (normalizeWhitespace(line) === normalizedFind) {
      yield line;
    } else {
      const normalizedLine = normalizeWhitespace(line);
      if (normalizedLine.includes(normalizedFind)) {
        const words = find.trim().split(/\s+/);
        if (words.length > 0) {
          const pattern = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
          try {
            const regex = new RegExp(pattern);
            const match = line.match(regex);
            if (match) yield match[0];
          } catch (_e) { /* expected: new RegExp throws SyntaxError when the escaped word-join pattern is still invalid (e.g. a lone surrogate in `find`); this replacer yields no candidate for that line and the caller falls through to the next replacer strategy. */ }
        }
      }
    }
  }

  // Multi-line matches
  const findLines = find.split('\n');
  if (findLines.length > 1) {
    for (let i = 0; i <= lines.length - findLines.length; i++) {
      const block = lines.slice(i, i + findLines.length);
      if (normalizeWhitespace(block.join('\n')) === normalizedFind) {
        yield block.join('\n');
      }
    }
  }
}

// ── Strategy 5: IndentationFlexibleReplacer ──
// Strip common indentation prefix. Ported from OpenCode edit.ts line 440.

function* IndentationFlexibleReplacer(content, find) {
  const removeIndentation = (text) => {
    const lines = text.split('\n');
    const nonEmpty = lines.filter((l) => l.trim().length > 0);
    if (nonEmpty.length === 0) return text;
    const minIndent = Math.min(
      ...nonEmpty.map((l) => { const m = l.match(/^(\s*)/); return m ? m[1].length : 0; }),
    );
    return lines.map((l) => (l.trim().length === 0 ? l : l.slice(minIndent))).join('\n');
  };

  const normalizedFind = removeIndentation(find);
  const contentLines = content.split('\n');
  const findLines = find.split('\n');

  for (let i = 0; i <= contentLines.length - findLines.length; i++) {
    const block = contentLines.slice(i, i + findLines.length).join('\n');
    if (removeIndentation(block) === normalizedFind) {
      yield block;
    }
  }
}

// ── Strategy 6: EscapeNormalizedReplacer ──
// Unescape \n, \t, \', etc. Ported from OpenCode edit.ts line 468.

function* EscapeNormalizedReplacer(content, find) {
  const unescapeString = (str) => {
    return str.replace(/\\(n|t|r|'|"|`|\\|\n|\$)/g, (match, ch) => {
      switch (ch) {
        case 'n': return '\n';
        case 't': return '\t';
        case 'r': return '\r';
        case "'": return "'";
        case '"': return '"';
        case '`': return '`';
        case '\\': return '\\';
        case '\n': return '\n';
        case '$': return '$';
        default: return match;
      }
    });
  };

  const unescapedFind = unescapeString(find);

  if (content.includes(unescapedFind)) {
    yield unescapedFind;
  }

  const lines = content.split('\n');
  const findLines = unescapedFind.split('\n');

  for (let i = 0; i <= lines.length - findLines.length; i++) {
    const block = lines.slice(i, i + findLines.length).join('\n');
    if (unescapeString(block) === unescapedFind) {
      yield block;
    }
  }
}

// ── Strategy 7: TrimmedBoundaryReplacer ──
// Trim entire old_string boundaries. Ported from OpenCode edit.ts line 531.

function* TrimmedBoundaryReplacer(content, find) {
  const trimmedFind = find.trim();
  if (trimmedFind === find) return; // Already trimmed, no point

  if (content.includes(trimmedFind)) {
    yield trimmedFind;
  }

  const lines = content.split('\n');
  const findLines = find.split('\n');

  for (let i = 0; i <= lines.length - findLines.length; i++) {
    const block = lines.slice(i, i + findLines.length).join('\n');
    if (block.trim() === trimmedFind) {
      yield block;
    }
  }
}

// ── Strategy 8: ContextAwareReplacer ──
// Anchor lines + 50% middle match heuristic. Ported from OpenCode edit.ts line 557.

function* ContextAwareReplacer(content, find) {
  const findLines = find.split('\n');
  if (findLines.length < 3) return;
  if (findLines[findLines.length - 1] === '') findLines.pop();

  const contentLines = content.split('\n');
  const firstLine = findLines[0].trim();
  const lastLine = findLines[findLines.length - 1].trim();

  for (let i = 0; i < contentLines.length; i++) {
    if (contentLines[i].trim() !== firstLine) continue;

    for (let j = i + 2; j < contentLines.length; j++) {
      if (contentLines[j].trim() === lastLine) {
        const blockLines = contentLines.slice(i, j + 1);

        if (blockLines.length === findLines.length) {
          let matchingLines = 0;
          let totalNonEmptyLines = 0;

          for (let k = 1; k < blockLines.length - 1; k++) {
            const blockLine = blockLines[k].trim();
            const findLine = findLines[k].trim();
            if (blockLine.length > 0 || findLine.length > 0) {
              totalNonEmptyLines++;
              if (blockLine === findLine) matchingLines++;
            }
          }

          if (totalNonEmptyLines === 0 || matchingLines / totalNonEmptyLines >= 0.5) {
            yield blockLines.join('\n');
            break;
          }
        }
        break;
      }
    }
  }
}

// ── Strategy 9: MultiOccurrenceReplacer ──
// All exact matches (for replaceAll mode). Ported from OpenCode edit.ts line 517.

function* MultiOccurrenceReplacer(content, find) {
  let startIndex = 0;
  while (true) {
    const index = content.indexOf(find, startIndex);
    if (index === -1) break;
    yield find;
    startIndex = index + find.length;
  }
}

// ── Main replace() function ──
// Tries all 9 strategies in order. Ported from OpenCode edit.ts line 651.

const REPLACERS = [
  { name: 'SimpleReplacer', fn: SimpleReplacer },
  { name: 'LineTrimmedReplacer', fn: LineTrimmedReplacer },
  { name: 'BlockAnchorReplacer', fn: BlockAnchorReplacer },
  { name: 'WhitespaceNormalizedReplacer', fn: WhitespaceNormalizedReplacer },
  { name: 'IndentationFlexibleReplacer', fn: IndentationFlexibleReplacer },
  { name: 'EscapeNormalizedReplacer', fn: EscapeNormalizedReplacer },
  { name: 'TrimmedBoundaryReplacer', fn: TrimmedBoundaryReplacer },
  { name: 'ContextAwareReplacer', fn: ContextAwareReplacer },
  { name: 'MultiOccurrenceReplacer', fn: MultiOccurrenceReplacer },
];

/**
 * Replace oldString with newString in content using a 9-strategy chain.
 * @param {string} content - File content
 * @param {string} oldString - Text to find (may be slightly wrong)
 * @param {string} newString - Replacement text
 * @param {boolean} [replaceAll=false] - Replace all occurrences
 * @returns {string} - Updated content
 * @throws {Error} If not found or ambiguous
 */
function replace(content, oldString, newString, replaceAll = false) {
  return replaceDetailed(content, oldString, newString, replaceAll).content;
}

/**
 * Replace oldString with newString and return metadata about the winning strategy.
 * Existing callers should use replace(); metrics/instrumentation can use this API.
 *
 * @returns {{ content: string, replacerUsed: string, replaced: number, matchLength: number }}
 */
function replaceDetailed(content, oldString, newString, replaceAll = false) {
  if (oldString === newString) {
    throw new Error('No changes to apply: oldString and newString are identical.');
  }

  // Binary file guard
  if (content.includes('\x00')) {
    throw new Error('Cannot edit binary file (contains null bytes).');
  }

  const contentHadBom = hasBom(content);
  const contentForMatch = contentHadBom ? content.slice(1) : content;

  // Normalize line endings for matching
  const ending = detectLineEnding(contentForMatch);
  const old = convertToLineEnding(normalizeLineEndings(stripBom(oldString)), ending);
  const next = convertToLineEnding(normalizeLineEndings(stripBom(newString)), ending);

  let notFound = true;

  for (const { name, fn } of REPLACERS) {
    for (const search of fn(contentForMatch, old)) {
      const index = contentForMatch.indexOf(search);
      if (index === -1) continue;
      notFound = false;
      assertReasonableMatch(old, search, name);

      if (replaceAll) {
        const replaced = contentForMatch.split(search).length - 1;
        return {
          content: `${contentHadBom ? '\uFEFF' : ''}${contentForMatch.replaceAll(search, next)}`,
          replacerUsed: name,
          replaced,
          matchLength: search.length,
        };
      }

      const lastIndex = contentForMatch.lastIndexOf(search);
      if (index !== lastIndex) continue; // ambiguous — try next strategy
      const updated = contentForMatch.substring(0, index) + next + contentForMatch.substring(index + search.length);
      return {
        content: `${contentHadBom ? '\uFEFF' : ''}${updated}`,
        replacerUsed: name,
        replaced: 1,
        matchLength: search.length,
      };
    }
  }

  if (notFound) {
    const err = new Error(
      'Could not find oldString in the file. It must match exactly, including whitespace, indentation, and line endings.',
    );
    err.code = 'EDIT_NOT_FOUND';
    err.replacer = null;
    throw err;
  }
  const err = new Error('Found multiple matches for oldString. Provide more surrounding context to make the match unique.');
  err.code = 'EDIT_AMBIGUOUS';
  err.replacer = null;
  throw err;
}

/**
 * Apply multiple edits to a single file sequentially.
 * Each edit sees the result of the previous one. Stops on first failure.
 *
 * @param {string} filePath - Absolute path to file
 * @param {Array<{ old_string: string, new_string: string }>} edits - Edit pairs
 * @returns {{ edits_applied: number, edits_failed: number, first_failure_index?: number, error?: string, path: string }}
 */
function multiEdit(filePath, edits) {
  const fs = require('node:fs');
  let content = fs.readFileSync(filePath, 'utf8');
  let applied = 0;

  for (let i = 0; i < edits.length; i++) {
    try {
      content = replace(content, edits[i].old_string, edits[i].new_string);
      applied++;
    } catch (err) {
      // Write what we have so far
      if (applied > 0) fs.writeFileSync(filePath, content, 'utf8');
      return {
        edits_applied: applied,
        edits_failed: edits.length - applied,
        first_failure_index: i,
        error: err.message,
        path: filePath,
      };
    }
  }

  fs.writeFileSync(filePath, content, 'utf8');
  return { edits_applied: applied, edits_failed: 0, path: filePath };
}

module.exports = {
  replace,
  replaceDetailed,
  multiEdit,
  levenshtein,
  isDisproportionateMatch,
  normalizeLineEndings,
  detectLineEnding,
  convertToLineEnding,
  SimpleReplacer,
  LineTrimmedReplacer,
  BlockAnchorReplacer,
  WhitespaceNormalizedReplacer,
  IndentationFlexibleReplacer,
  EscapeNormalizedReplacer,
  TrimmedBoundaryReplacer,
  ContextAwareReplacer,
  MultiOccurrenceReplacer,
  REPLACERS,
};
