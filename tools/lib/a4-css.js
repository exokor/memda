'use strict';

// A4 CSS mode (docs/contributing/split-files.md, frontend recipe): split a stylesheet at top-level rule
// boundaries into ordered part files. The pages that <link> the stylesheet get one generated
// <link> per part right BEFORE the original link line (tools/lib/a4-browser.js syncHost, kind
// 'css'), so the cascade order of every rule is unchanged.
//
//   entry:   the moved lines become one line `/* @a4-moved <id> -> <spec> */` each; the unmoved
//            tail of the stylesheet stays in the entry (the entry's own <link> is the last one);
//   section: `/* @a4-section <id> mode=css ... */`, a note, `/* @a4-prelude-end */`, the verbatim
//            lines, `/* @a4-epilogue-begin */`.
// tools/lib/a4-virtual.js reverses both (V = the pre-split file, byte for byte).
//
// Rules the tool enforces (refusals, never silent): cuts only where nothing is open (no
// declaration block, @media/@supports/@layer/@keyframes body, comment, string or paren group is
// split); the moved ranges are a contiguous PREFIX of the file (line 1 .. K) in order; any
// @charset refuses (it must be the first bytes of a file, a part starts with its header comment);
// @import / @namespace must precede every other rule and must sit in the first part; a relative
// url()/@import target refuses when a part lives in another directory than the entry.

const path = require('node:path');
const V = require('./a4-virtual');

class CssSplitError extends Error {
  constructor(problems) {
    super(`split-section refused:\n  ${problems.join('\n  ')}`);
    this.problems = problems;
  }
}

const CSS_SECTION_HEADER = '/* @a4-section ';
const CSS_PRELUDE_END = '/* @a4-prelude-end */';
const CSS_EPILOGUE_BEGIN = '/* @a4-epilogue-begin */';
const CSS_MOVED_RE = /^\/\* @a4-moved ([A-Za-z0-9_./-]+) -> (\S+) \*\/$/;

// Top-level statements and the newline offsets at which nothing is open.
function scan(text) {
  const statements = []; // { start, end, at }
  const safeNewlines = new Set();
  let depth = 0; let paren = 0; let cur = null;
  const problems = [];
  let i = 0;
  const n = text.length;
  const clean = () => depth === 0 && paren === 0 && !cur;
  while (i < n) {
    const c = text[i];
    if (c === '/' && text[i + 1] === '*') {
      const e = text.indexOf('*/', i + 2);
      if (e < 0) { problems.push(`unterminated comment at offset ${i}`); break; }
      i = e + 2;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && text[j] !== c) {
        if (text[j] === '\\') j += 1;
        else if (text[j] === '\n') { problems.push(`unterminated string at offset ${i}`); break; }
        j += 1;
      }
      if (!cur && depth === 0) cur = { start: i, at: null };
      i = j + 1;
      continue;
    }
    if (c === '\\') { if (!cur && depth === 0) cur = { start: i, at: null }; i += 2; continue; }
    if (c === '\n') { if (clean()) safeNewlines.add(i); i += 1; continue; }
    if (/\s/.test(c)) { i += 1; continue; }
    if (depth === 0 && !cur) {
      const m = c === '@' ? /^@[\w-]+/.exec(text.slice(i, i + 40)) : null;
      cur = { start: i, at: m ? m[0].slice(1).toLowerCase() : null };
    }
    if (c === '(') paren += 1;
    else if (c === ')') paren = Math.max(0, paren - 1);
    else if (paren === 0 && c === '{') depth += 1;
    else if (paren === 0 && c === '}') {
      depth -= 1;
      if (depth < 0) { problems.push(`unbalanced } at offset ${i}`); depth = 0; }
      if (depth === 0 && cur) { statements.push({ ...cur, end: i + 1, block: true }); cur = null; }
    } else if (paren === 0 && c === ';' && depth === 0) {
      if (cur) statements.push({ ...cur, end: i + 1, block: false });
      cur = null;
    }
    i += 1;
  }
  if (depth !== 0 || paren !== 0 || cur) problems.push('the stylesheet ends inside an open block / statement');
  if (clean()) safeNewlines.add(n);
  return { statements, safeNewlines, problems };
}

function lineEndOffset(offs, n, textLen) { return n < offs.length ? offs[n] - 1 : textLen; }

function analyzeCss({ vText, entryAbs, sections }) {
  const problems = [];
  const offs = V.lineOffsets(vText);
  const lineStart = (n) => offs[n - 1];
  const lineEnd = (n) => lineEndOffset(offs, n, vText.length);
  const secs = [...sections].sort((a, b) => a.from - b.from).map(s => ({ ...s, start: lineStart(s.from), end: lineEnd(s.to) }));
  const sc = scan(vText);
  problems.push(...sc.problems);
  let expect = 1;
  secs.forEach((s, i) => {
    if (!/^[A-Za-z0-9_./-]+$/.test(s.id)) problems.push(`section id "${s.id}" must match [A-Za-z0-9_./-]+`);
    if (s.from < 1 || s.to > offs.length || s.from > s.to) { problems.push(`section ${s.id}: bad range ${s.from}-${s.to}`); return; }
    if (s.from !== expect) problems.push(`section ${s.id} starts at V ${s.from}, expected ${expect}: CSS parts must be a contiguous prefix of the file in order (they are linked before the entry, so cascade order is only preserved for a prefix)`);
    expect = s.to + 1;
    if (!sc.safeNewlines.has(s.end)) problems.push(`section ${s.id}: V line ${s.to} ends inside a rule / at-rule block / comment (cut only between top-level statements)`);
    const text = vText.slice(s.start, s.end);
    if (text.includes('@a4-')) problems.push(`section ${s.id}: contains an @a4- marker`);
    if (!sc.statements.some(st => st.start >= s.start && st.end <= s.end)) problems.push(`section ${s.id} contains no rule`);
    if (path.dirname(s.file) !== path.dirname(entryAbs) && /url\(\s*['"]?(?![/#]|data:|https?:|about:)|@import\s+(?:url\(\s*)?['"](?![/]|https?:)/i.test(text)) {
      problems.push(`section ${s.id}: has a relative url()/@import target but lives in ${path.dirname(path.relative(path.dirname(entryAbs), s.file)) || '.'}/ -- it would resolve differently`);
    }
    if (i > 0 && secs[i - 1].to >= s.from) problems.push(`sections ${secs[i - 1].id} and ${s.id} overlap`);
  });
  let sawRule = false;
  for (const st of sc.statements) {
    if (st.at === 'charset') problems.push(`@charset at V line ${lineOf(offs, st.start)}: refused (it must be the first bytes of a file; a part starts with its generated header)`);
    const first = secs.length && st.start >= secs[0].start && st.end <= secs[0].end;
    if (st.at === 'import' || st.at === 'namespace') {
      if (sawRule) problems.push(`@${st.at} at V line ${lineOf(offs, st.start)} follows other rules: invalid (browsers ignore it) -- fix the ordering first`);
      else if (secs.length && !first) problems.push(`@${st.at} at V line ${lineOf(offs, st.start)} would not stay at the top of its file: it must be in the first part`);
      if (st.at === 'namespace') sawRule = false;
    } else if (!(st.at === 'layer' && !st.block)) sawRule = true;
  }
  if (problems.length) throw new CssSplitError(problems);
  return { vText, entryAbs, secs, offs, lineStart, lineEnd };
}

function lineOf(offs, off) { let lo = 0; let hi = offs.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (offs[m] <= off) lo = m; else hi = m - 1; } return lo + 1; }

function generateCss(a) {
  const { vText, entryAbs, secs, lineStart, lineEnd } = a;
  const out = new Map();
  for (const s of secs) {
    const rel = path.relative(path.dirname(s.file), entryAbs).split(path.sep).join('/');
    const lines = [
      `${CSS_SECTION_HEADER}${s.id} mode=css -- moved verbatim from ${rel} (V lines ${s.from}-${s.to}) by tools/split-section.js. */`,
      '/* A part of a split stylesheet, linked just before the stylesheet it came from (cascade order = file order). Edit freely; then',
      '   `node tools/split-section.js rebuild <entry>` (docs/contributing/split-files.md). */',
      CSS_PRELUDE_END, vText.slice(s.start, s.end), CSS_EPILOGUE_BEGIN,
    ];
    out.set(s.file, `${lines.join('\n')}\n`);
  }
  const pieces = [];
  let cursor = 0;
  for (const s of secs) {
    pieces.push(vText.slice(cursor, lineStart(s.from)), `/* @a4-moved ${s.id} -> ${relSpec(entryAbs, s.file)} */`);
    cursor = lineEnd(s.to);
  }
  pieces.push(vText.slice(cursor));
  out.set(entryAbs, pieces.join(''));
  return out;
}

function relSpec(fromFile, toFile) {
  const rel = path.relative(path.dirname(fromFile), toFile).split(path.sep).join('/');
  return rel.startsWith('.') ? rel : `./${rel}`;
}

function reportCss(a, files) {
  const lines = [];
  for (const s of a.secs) {
    const n = files.get(s.file).split('\n').length - 1;
    lines.push(`section ${s.id}: V ${s.from}-${s.to} (${s.to - s.from + 1} lines) -> ${path.relative(process.cwd(), s.file)} [${n} lines]`);
    if (n > 1500) lines.push('  WARNING: part exceeds 1,500 lines -- cut it smaller');
  }
  const entryLines = files.get(a.entryAbs).split('\n').length - 1;
  lines.push(`entry ${path.relative(process.cwd(), a.entryAbs)}: ${entryLines} lines (${a.secs.length} @a4-moved markers + the unmoved tail)`);
  return lines.join('\n');
}

// Cut points for `--max N`: greedy contiguous parts of <= max lines ending at a safe newline
// (preferring a cut right before a banner comment), until the unmoved tail plus its markers
// fits in max lines. Returns [{ from, to }].
function planParts(vText, max) {
  const offs = V.lineOffsets(vText);
  const total = offs.length - (vText.endsWith('\n') ? 1 : 0);
  const { safeNewlines } = scan(vText);
  const lineEnds = (n) => lineEndOffset(offs, n, vText.length);
  const parts = [];
  let from = 1;
  while (total - from + 1 + parts.length + 1 > max) {
    let best = null; let bestBanner = null;
    for (let to = from + max - 1; to >= from + Math.floor(max * 0.6); to -= 1) {
      if (!safeNewlines.has(lineEnds(to))) continue;
      if (!best) best = to;
      const next = vText.slice(offs[to], offs[to] + 2);
      if (next === '/*' || vText.slice(offs[to - 1], lineEnds(to)).trim() === '') { bestBanner = to; break; }
    }
    const to = bestBanner || best;
    if (!to) throw new CssSplitError([`no safe cut between V ${from + Math.floor(max * 0.6)} and ${from + max - 1}`]);
    parts.push({ from, to });
    from = to + 1;
  }
  return parts;
}

module.exports = {
  CssSplitError, CSS_SECTION_HEADER, CSS_PRELUDE_END, CSS_EPILOGUE_BEGIN, CSS_MOVED_RE,
  scan, analyzeCss, generateCss, reportCss, planParts,
};
