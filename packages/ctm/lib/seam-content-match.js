'use strict';

const ANSI_OSC = /\x1b\][^\x07]*(?:\x07|\x1b\\)/g;
const ANSI_CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const NON_CONTENT = /history re-rendered|live view continues below|⟳ history from/i;

function normalizeSeamLine(value) {
  return String(value || '')
    .replace(ANSI_OSC, '')
    .replace(ANSI_CSI, '')
    .replace(/[│┃]/g, '|')
    .replace(/^\s*[•▸▶◦·*⏺✳❯›]+\s*/, '')
    .replace(/^\s*\|\s*/, '')
    .replace(/\s*\|\s*$/, '')
    .replace(/\s*\|\s*/g, ' | ')
    .replace(/\s+/g, ' ')
    .trim();
}

// `index` is the position in the ORIGINAL values array, preserved across the head/tail
// slice and the blank/non-content filter. Callers that act on a match (the seam trim)
// need to map a matched normalized line back to the physical seed line it came from —
// without it they can only act at whole-span granularity and delete unwitnessed content.
function normalizedSeamLines(values, opts = {}) {
  const source = Array.isArray(values) ? values : [];
  const limit = Math.max(1, Math.floor(Number(opts.limit) || 60));
  const offset = opts.edge === 'head' ? 0 : Math.max(0, source.length - limit);
  const bounded = opts.edge === 'head' ? source.slice(0, limit) : source.slice(offset);
  return bounded
    .map((value, i) => ({ index: offset + i, raw: String(value || ''), text: normalizeSeamLine(value) }))
    .filter((line) => line.text && !NON_CONTENT.test(line.text));
}

function isToolOnly(lines) {
  return lines.length > 0 && lines.every((line) => /^(?:Ran \d+|⎿|\$|tool\b)/i.test(line.text));
}

function joinedLineOffsets(lines) {
  let text = '';
  const ranges = [];
  for (const line of lines) {
    if (text) text += ' ';
    const start = text.length;
    text += line.text;
    ranges.push({ start, end: text.length });
  }
  return { text, ranges };
}

function coveredLineCount(ranges, start, end) {
  let count = 0;
  for (const range of ranges) {
    if (range.end > start && range.start < end) count += 1;
  }
  return count;
}

// Match a suffix of seedLines against a contiguous region of liveLines. Joining
// normalized physical lines makes the comparison tolerant of width-only rewraps;
// line-range accounting preserves the conservative three-line evidence floor.
function findDistinctiveSeamMatch(seedLines, liveLines, opts = {}) {
  const minLines = Math.max(3, Math.floor(Number(opts.minLines) || 3));
  const minChars = Math.max(40, Math.floor(Number(opts.minChars) || 40));
  const seed = normalizedSeamLines(seedLines, { edge: 'tail', limit: opts.seedLimit || 60 });
  const live = normalizedSeamLines(liveLines, { edge: opts.liveEdge || 'all', limit: opts.liveLimit || 120 });
  if (seed.length < minLines || live.length < minLines) return null;

  const liveJoined = joinedLineOffsets(live);
  for (let start = 0; start <= seed.length - minLines; start += 1) {
    const candidateLines = seed.slice(start);
    if (candidateLines.length < minLines || isToolOnly(candidateLines)) continue;
    const candidate = candidateLines.map((line) => line.text).join(' ');
    if (candidate.length < minChars) continue;
    let from = 0;
    while (from <= liveJoined.text.length - candidate.length) {
      const matchAt = liveJoined.text.indexOf(candidate, from);
      if (matchAt < 0) break;
      const matchEnd = matchAt + candidate.length;
      if (coveredLineCount(liveJoined.ranges, matchAt, matchEnd) >= minLines) {
        return {
          seedStart: start,
          // Physical line index within `seedLines` where the witnessed region begins.
          // Everything before it is NOT in the live sample and must not be trimmed.
          seedStartLine: candidateLines[0].index,
          seedLines: candidateLines.length,
          liveStart: matchAt,
          chars: candidate.length,
        };
      }
      from = matchAt + 1;
    }
  }
  return null;
}

module.exports = {
  normalizeSeamLine,
  normalizedSeamLines,
  findDistinctiveSeamMatch,
};
