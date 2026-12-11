'use strict';

// A4 script mode (docs/contributing/split-files.md, frontend recipe): move a contiguous run of
// top-level FUNCTION declarations (and static classes / literal declarations) out of a classic
// script -- an inline <script> of an HTML page (public/index.html) or a flat .js file (e.g.
// js/stream-view.js) -- into its own classic script, loaded immediately BEFORE the original
// script. This continues the js/terminal/runtime-NN precedent: classic scripts share the global
// scope, function declarations have no load-time effect, so no link runtime is needed.
//
//   entry:   the moved lines become one line `// @a4-moved <id> -> <spec>`; an HTML entry also
//            gets `<script src="<section>?v=..."></script><!-- @a4-asset <key> -->` lines before the
//            inline script's `<script>` line (a .js entry gets them in its host pages, see
//            tools/lib/a4-browser.js syncHost);
//   section: `// @a4-section <id> mode=script` header, ['use strict';], `// @a4-prelude-end`, the
//            verbatim lines, `// @a4-epilogue-begin`.
// tools/lib/a4-virtual.js reverses both, so V (the virtual text) is the pre-split file.
// Lints reading through readLintSource see V (moved code keeps the entry's file attribution and
// ledgers need no re-key) and skip the section files (isLinkSectionFile); lints that read files
// physically see a new file -- retarget them (docs/contributing/split-files.md).
//
// Refusals: a range that is not whole top-level statements of ONE script, anything but function
// declarations / static classes / static declarations, server placeholders (`__CTM_...__`, only
// substituted in HTML), a moved name declared twice in the same script, module scripts.

const path = require('node:path');
const { parse, buildScopes, patternNames } = require('./a4-scope');
const { isStaticStatement } = require('./a4-split');
const V = require('./a4-virtual');
const B = require('./a4-browser');

class ScriptSplitError extends Error {
  constructor(problems) {
    super(`split-section refused:\n  ${problems.join('\n  ')}`);
    this.problems = problems;
  }
}

// Classic scripts of an entry: [{ start, end (content offsets), tagLineStart, strict }].
function classicScripts(vText, entryAbs) {
  if (!/\.html?$/.test(entryAbs)) return [{ start: 0, end: vText.length, tagLineStart: null, js: true, module: false }];
  const out = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(vText))) {
    const attrs = m[1] || '';
    if (/\bsrc\s*=/i.test(attrs)) continue;
    const type = /\btype\s*=\s*["']?([^"'\s>]+)/i.exec(attrs);
    const start = m.index + m[0].indexOf('>') + 1;
    out.push({
      start,
      end: start + m[2].length,
      tagLineStart: vText.lastIndexOf('\n', m.index - 1) + 1,
      tagStart: m.index,
      module: !!type && type[1].toLowerCase() === 'module',
      js: !type || /^(?:text|application)\/(?:java|ecma)script$/i.test(type[1]) || type[1].toLowerCase() === 'module',
    });
  }
  return out;
}

function analyzeScript({ vText, entryAbs, sections, requirers = [] }) {
  const problems = [];
  const offsets = V.lineOffsets(vText);
  const lineStart = (n) => offsets[n - 1];
  const lineEnd = (n) => (n < offsets.length ? offsets[n] - 1 : vText.length);
  const scripts = classicScripts(vText, entryAbs);
  const isHtml = /\.html?$/.test(entryAbs);
  const parsed = new Map(); // script -> { top, names: Map(name -> [stmt index]) , strict }
  const secs = [...sections].sort((a, b) => a.from - b.from).map(s => ({ ...s, start: lineStart(s.from), end: lineEnd(s.to) }));
  for (let i = 0; i < secs.length; i += 1) {
    const s = secs[i];
    if (!/^[A-Za-z0-9_./-]+$/.test(s.id)) problems.push(`section id "${s.id}" must match [A-Za-z0-9_./-]+`);
    if (s.from < 1 || s.to > offsets.length || s.from > s.to) problems.push(`section ${s.id}: bad range ${s.from}-${s.to}`);
    if (i > 0 && secs[i - 1].to >= s.from) problems.push(`sections ${secs[i - 1].id} and ${s.id} overlap`);
  }
  if (!isHtml && requirers.length) {
    problems.push(`${path.basename(entryAbs)} is also loaded with require() (${requirers.slice(0, 4).join(', ')}${requirers.length > 4 ? ', ...' : ''}): the moved functions would not be in its module scope. Convert those readers to vm-run the virtual text first (docs/contributing/split-files.md), then split`);
  }
  if (problems.length) throw new ScriptSplitError(problems);
  for (const s of secs) {
    const sc = scripts.find(x => s.start >= x.start && s.end <= x.end);
    if (!sc) { problems.push(`section ${s.id} (V ${s.from}-${s.to}) is not inside one inline classic <script>`); continue; }
    if (sc.module || !sc.js) { problems.push(`section ${s.id}: module / non-JS scripts cannot be split`); continue; }
    s.script = sc;
    if (!parsed.has(sc)) {
      const body = vText.slice(sc.start, sc.end);
      let ast;
      try { ast = parse(body); } catch (error) { problems.push(`section ${s.id}: script does not parse: ${error.message}`); continue; }
      const { programScope } = buildScopes(ast);
      const names = new Map();
      ast.body.forEach((st, idx) => {
        const declared = st.type === 'FunctionDeclaration' || st.type === 'ClassDeclaration' ? [st.id.name]
          : st.type === 'VariableDeclaration' ? st.declarations.flatMap(d => patternNames(d.id).map(n => n.name)) : [];
        for (const n of declared) { if (!names.has(n)) names.set(n, []); names.get(n).push(idx); }
      });
      const strict = ast.body.some(st => st.type === 'ExpressionStatement' && st.directive === 'use strict');
      parsed.set(sc, { ast, programScope, names, strict, top: ast.body.map(st => ({ st, start: sc.start + st.start, end: sc.start + st.end })) });
    }
    const p = parsed.get(sc);
    if (!p) continue;
    s.strict = p.strict;
    s.stmts = [];
    for (let idx = 0; idx < p.top.length; idx += 1) {
      const t = p.top[idx];
      const inside = t.start >= s.start && t.end <= s.end;
      const cuts = (t.start < s.start && t.end > s.start) || (t.start < s.end && t.end > s.end);
      if (cuts) problems.push(`section ${s.id} (V ${s.from}-${s.to}) cuts the statement at V lines ${B.lineOfOffset(vText, t.start)}-${B.lineOfOffset(vText, t.end)}`);
      if (inside) s.stmts.push(idx);
    }
    if (!s.stmts.length) { problems.push(`section ${s.id} contains no statements`); continue; }
    for (const idx of s.stmts) {
      const { st } = p.top[idx];
      const where = `section ${s.id} V line ${B.lineOfOffset(vText, p.top[idx].start)}`;
      if (st.type === 'ExpressionStatement' && st.directive) { problems.push(`${where}: the directive prologue stays in the entry`); continue; }
      if (!isStaticStatement(st, p.programScope)) {
        problems.push(`${where}: only function declarations, static classes and literal declarations can move in script mode (found ${st.type}) -- they must have no load-time effect`);
        continue;
      }
    }
    const text = vText.slice(s.start, s.end);
    if (/__CTM_[A-Z0-9_]+__/.test(text)) problems.push(`section ${s.id}: contains a server placeholder (${/__CTM_[A-Z0-9_]+__/.exec(text)[0]}), substituted only in the HTML page -- keep it in the entry`);
    if (text.includes('@a4-')) problems.push(`section ${s.id}: contains an @a4- marker`);
    if (isHtml && /<\/script/i.test(text)) problems.push(`section ${s.id}: contains </script`);
  }
  // duplicate top-level names: a moved name must be declared exactly once in its script
  for (const s of secs) {
    const p = s.script && parsed.get(s.script);
    if (!p || !s.stmts) continue;
    for (const [n, list] of p.names) {
      if (list.length > 1 && list.some(i => s.stmts.includes(i))) problems.push(`section ${s.id}: \`${n}\` is declared ${list.length} times in its script (the later declaration wins; moving one changes which) -- dedupe first`);
    }
  }
  if (problems.length) throw new ScriptSplitError(problems);
  return { vText, entryAbs, secs, offsets, lineStart, lineEnd, isHtml };
}

function assetQuery(vText) {
  const m = /<script\b[^>]*\bsrc=["'][^"'?]+(\?v=__[A-Z0-9_]+__)["']/.exec(vText);
  return m ? m[1] : '';
}

function generateScript(a) {
  const { vText, entryAbs, secs, lineStart, lineEnd, isHtml } = a;
  const out = new Map();
  const key = B.publicKey(entryAbs);
  for (const s of secs) {
    const rel = path.relative(path.dirname(s.file), entryAbs).split(path.sep).join('/');
    const lines = [
      `${V.SECTION_HEADER}${s.id} mode=script -- moved verbatim from ${rel} (V lines ${s.from}-${s.to}) by tools/split-section.js.`,
      '// A classic script of function declarations, loaded just before the script it came from. Edit freely;',
      '// keep it free of load-time effects; then `node tools/split-section.js rebuild <entry>` (docs/contributing/split-files.md).',
    ];
    if (s.strict) lines.push("'use strict';");
    lines.push(V.PRELUDE_END, vText.slice(s.start, s.end), V.EPILOGUE_BEGIN);
    out.set(s.file, `${lines.join('\n')}\n`);
  }
  const edits = secs.map(s => ({ start: lineStart(s.from), end: lineEnd(s.to), text: `// @a4-moved ${s.id} -> ${B.relSpec(entryAbs, s.file)}` }));
  if (isHtml) {
    const q = assetQuery(vText);
    const byScript = new Map();
    for (const s of secs) { if (!byScript.has(s.script)) byScript.set(s.script, []); byScript.get(s.script).push(s); }
    for (const [sc, list] of byScript) {
      const tagLine = vText.slice(sc.tagLineStart, sc.tagStart);
      if (tagLine.trim()) throw new ScriptSplitError([`the inline <script> at V line ${B.lineOfOffset(vText, sc.tagStart)} must start its line`]);
      const tags = list.map(s => `${tagLine}<script src="${path.posix.relative(path.posix.dirname(key), B.publicKey(s.file))}${q}"></script><!-- @a4-asset ${key} -->`);
      edits.push({ start: sc.tagLineStart, end: sc.tagLineStart, text: `${tags.join('\n')}\n`, zero: true });
    }
  }
  edits.sort((x, y) => x.start - y.start || (y.zero ? 1 : 0) - (x.zero ? 1 : 0));
  const pieces = [];
  let cursor = 0;
  for (const e of edits) { pieces.push(vText.slice(cursor, e.start), e.text); cursor = e.end; }
  pieces.push(vText.slice(cursor));
  out.set(entryAbs, pieces.join(''));
  return out;
}

function reportScript(a, files) {
  const lines = [];
  for (const s of a.secs) {
    const text = files.get(s.file);
    const n = text.split('\n').length - 1;
    lines.push(`section ${s.id}: V ${s.from}-${s.to} (${s.to - s.from + 1} lines) -> ${path.relative(process.cwd(), s.file)} [${n} lines]`);
    lines.push(`  mode: script (${s.stmts.length} top-level declarations${s.strict ? ', strict' : ''})`);
    if (n > 1500) lines.push('  WARNING: section file exceeds 1,500 lines -- cut the range smaller (or list a >1,500-line function as a file-size exception)');
  }
  return lines.join('\n');
}

module.exports = { analyzeScript, generateScript, reportScript, ScriptSplitError, classicScripts };
