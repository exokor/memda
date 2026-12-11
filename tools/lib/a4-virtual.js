'use strict';

// A4 virtual source (docs/contributing/split-files.md): rebuild the PRE-SPLIT text of an entry file
// (e.g. packages/ctm/server.js) from the entry plus the section files tools/split-section.js
// moved out of it. Used by tools/split-section.js (round-trip proof), tools/source-pin-lint.js
// (`<ctm-server>` / `<a4:path>` targets) and the test helpers that read server.js source text.
//
// Reconstruction is purely structural and reverses only what the codemod generates:
//   entry:   drop the `// @a4-link-begin..end` block and `... // @a4-link` lines; replace each
//            `srv.$run('<id>');` line -- and each member-section marker line (`... // @a4-members
//            <id>`, a run of class/literal members, tools/lib/a4-members.js) -- with that section's body;
//   section: body = lines between `// @a4-prelude-end` and `// @a4-epilogue-begin`;
//   both:    srv.$set('x', V)                    -> x = V
//            srv.$set('x', x OP (V), 'OP=')      -> x OP= V
//            x || srv.$set('x', V, '||=')         -> x ||= V        (also &&=, ??=)
//            srv.$set('x', srv.$inc(x, ±1), op)   -> x++ / x-- / ++x / --x
//            srv.$step(() => { S });              -> S
//            let a; srv.$step(() => { (D); }, 'K');  -> K D;   (K = const|let|var|class)
// so the result equals the original file byte-for-byte at split time, and afterwards is the
// "logical" server.js that source pins and text-reading tests keep asserting against.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

// ── the parser dependencies ─────────────────────────────────────────────────────────────────────
//
// acorn and eslint-visitor-keys used to be read here by BARE NAME, and a bare require() consults
// NODE_PATH: the runner's module path, not this revision, decided which parser reconstructed a
// virtual source. They are read through FIXED RELATIVE specifiers from this module instead, so the
// install is always
// `<repo root>/node_modules` -- the same directory in the tools checkout (tools/lib -> root) and in
// an export (tools/lib -> root) -- and the version recorded beside it in the tree's own lockfile is
// the pin. A relative specifier never falls through to NODE_PATH's global folders, which is why this
// is the resolution; require.resolve's `paths` option does (measured), so it would need a
// containment check to say the same thing. A missing dependency, an install the lockfile says
// nothing about, or a version it disagrees with is a refusal (PARSER_DEP_UNAVAILABLE /
// PARSER_DEP_VERSION_MISMATCH), never a weaker parse. Both specifiers stay literal calls: a computed
// one is an undeclared dynamic-require site, and this module has no reason to add one.
const REPO_ROOT = path.resolve(__dirname, '..', '..');

function depError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// The version this tree's own lockfile records for `name`: the pin the resolved install is measured
// against. Read from the tree the module ships in, so the tools checkout and an export each check
// their own install.
function pinnedVersion(name) {
  let lock;
  try {
    lock = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package-lock.json'), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
  const entry = lock.packages && lock.packages[`node_modules/${name}`];
  return entry && typeof entry.version === 'string' ? entry.version : null;
}

function installedVersion(name) {
  const manifest = path.join(REPO_ROOT, 'node_modules', name, 'package.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    return typeof parsed.version === 'string' ? parsed.version : null;
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

// One package: load it from this module's own install, then prove the pin. `load` is a thunk so the
// version is read (and refused on) before a parser the lockfile does not describe is ever executed.
function loadPinnedDep(name, load) {
  let mod;
  try {
    mod = load();
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error; // HANDLE: not installed here is the refusal below
    throw depError('PARSER_DEP_UNAVAILABLE', `${name} is not installed in this tree (node_modules/${name}): the A4 virtual source is read with the parser this repository pins; run npm ci here (the runner's NODE_PATH is never consulted)`);
  }
  const found = installedVersion(name);
  const wanted = pinnedVersion(name);
  if (found === null || wanted === null) {
    throw depError('PARSER_DEP_UNAVAILABLE', `${name}: node_modules/${name} is installed but package-lock.json records no version for it, so the parser that reads this tree cannot be proven; run npm ci here`);
  }
  if (found !== wanted) {
    throw depError('PARSER_DEP_VERSION_MISMATCH', `${name}: package-lock.json pins ${wanted}, node_modules/${name} is ${found}`);
  }
  return mod;
}

let parser = null;

// Resolved lazily and once: a caller that only reads section files (readLintSource's short circuit)
// never parses, so it must not need a parser either.
function parserDeps() {
  if (parser) return parser;
  parser = {
    acorn: loadPinnedDep('acorn', () => require('../../node_modules/acorn')),
    KEYS: loadPinnedDep('eslint-visitor-keys', () => require('../../node_modules/eslint-visitor-keys')).KEYS,
  };
  return parser;
}

const NS = 'srv';
const LINK_BEGIN = '// @a4-link-begin';
const LINK_END = '// @a4-link-end';
const LINK_LINE_SUFFIX = ' // @a4-link';
const PRELUDE_END = '// @a4-prelude-end';
const EPILOGUE_BEGIN = '// @a4-epilogue-begin';
const SECTION_HEADER = '// @a4-section ';
const RUN_RE = /^srv\.\$run\('([A-Za-z0-9_./-]+)'\);$/;
const DEFINE_RE = /^srv\.\$define\('([A-Za-z0-9_./-]+)', require\('([^']+)'\)\);$/;
// closure mode (browser IIFE entries): the section factory comes from the link runtime's loader
const DEFINE_SECTION_RE = /^srv\.\$define\('([A-Za-z0-9_./-]+)', srv\.\$section\('([^']+)'\)\);$/;
// script mode (classic scripts: an HTML inline <script> or a flat .js file): a run of function
// declarations moved into its own classic script loaded just before the original script
const MOVED_RE = /^\/\/ @a4-moved ([A-Za-z0-9_./-]+) -> (\S+)$/;
// member sections (mode class / object): one generated line inside the class body / literal
const MEMBERS_RE = / \/\/ @a4-members ([A-Za-z0-9_./-]+)$/;
const MEMBER_MODE_RE = /^\/\/ @a4-section \S+ mode=(class|object)\b/;
// css mode: ordered part files of a stylesheet (the same moved-line / section-file model, CSS comments)
const CSS_MOVED_RE = /^\/\* @a4-moved ([A-Za-z0-9_./-]+) -> (\S+) \*\/$/;
const CSS_SECTION_HEADER = '/* @a4-section ';
const CSS_PRELUDE_END = '/* @a4-prelude-end */';
const CSS_EPILOGUE_BEGIN = '/* @a4-epilogue-begin */';
const isSectionText = (t) => t.startsWith(SECTION_HEADER) || t.startsWith(CSS_SECTION_HEADER);
const hasMoved = (t) => t.includes('// @a4-moved ') || t.includes('/* @a4-moved ');
// generated asset references (a <script> tag line in an HTML file, an array-element line in a
// service worker precache list) for section scripts / the browser link runtime
const ASSET_LINE_RE = /(?:<!-- @a4-asset(?: (\S+)|-runtime) -->| \/\/ @a4-asset(?: (\S+)|-runtime))$/;
function assetLineKey(line) {
  const m = ASSET_LINE_RE.exec(line);
  if (!m) return null;
  return m[1] || m[2] || '<runtime>';
}
const STEP_PREFIX = 'srv.$step(() => { ';
const STEP_SUFFIX = ' });';
const LOGICAL_OPS = new Set(['||=', '&&=', '??=']);
const UPDATE_OPS = { '++': (n) => `${n}++`, '--': (n) => `${n}--`, '++x': (n) => `++${n}`, '--x': (n) => `--${n}` };

function parseLoose(text) {
  return parserDeps().acorn.parse(text, {
    ecmaVersion: 'latest', sourceType: 'script', allowReturnOutsideFunction: true, allowHashBang: true,
  });
}

function walk(node, fn, parent) {
  if (!node || typeof node.type !== 'string') return;
  fn(node, parent);
  const keys = parserDeps().KEYS[node.type] || [];
  for (const k of keys) {
    const c = node[k];
    if (Array.isArray(c)) { for (const x of c) walk(x, fn, node); }
    else if (c && typeof c.type === 'string') walk(c, fn, node);
  }
}

function isNsCall(node, method) {
  return node && node.type === 'CallExpression' && node.callee.type === 'MemberExpression'
    && !node.callee.computed && node.callee.object.type === 'Identifier' && node.callee.object.name === NS
    && node.callee.property.name === method;
}

function stringArg(node) {
  return node && node.type === 'Literal' && typeof node.value === 'string' ? node.value : null;
}

function fail(file, text, offset, msg) {
  const line = text.slice(0, offset).split('\n').length;
  throw new Error(`a4-virtual: ${file}:${line}: ${msg}`);
}

// Collect every generated site (srv.$step wrappers, deferred declarations, srv.$set writes)
// of a parseable file as { start, end, inner: [a, b], render(innerText) }. Sites nest (a $set
// inside a $step, a $set inside another $set's value); render() handles that recursively.
function collectSites(text, file) {
  const ast = parseLoose(text);
  const sites = [];
  walk(ast, (node, parent) => {
    if (node.type === 'ExpressionStatement' && isNsCall(node.expression, '$step')) {
      const call = node.expression;
      const src = text.slice(node.start, node.end);
      if (call.arguments.length === 1) {
        if (!src.startsWith(STEP_PREFIX) || !src.endsWith(STEP_SUFFIX)) fail(file, text, node.start, 'non-canonical srv.$step(...) wrapper');
        sites.push({ start: node.start, end: node.end, inner: [node.start + STEP_PREFIX.length, node.end - STEP_SUFFIX.length], render: (t) => t });
        return;
      }
      const kind = stringArg(call.arguments[1]);
      const head = `${STEP_PREFIX}(`;
      const tail = `); }, '${kind}');`;
      if (!kind || !src.startsWith(head) || !src.endsWith(tail)) fail(file, text, node.start, 'non-canonical deferred declaration');
      const body = parent && Array.isArray(parent.body) ? parent.body : null;
      const idx = body ? body.indexOf(node) : -1;
      const decl = idx > 0 ? body[idx - 1] : null;
      if (!decl || decl.type !== 'VariableDeclaration' || text.slice(decl.end, node.start) !== ' ') {
        fail(file, text, node.start, 'deferred declaration step without its hoisted declaration on the same line');
      }
      let innerStart = node.start + head.length;
      if (kind === 'class') {
        const m = /^[A-Za-z_$][\w$]* = /.exec(text.slice(innerStart, innerStart + 200));
        if (!m) fail(file, text, node.start, 'non-canonical deferred class');
        innerStart += m[0].length;
        sites.push({ start: decl.start, end: node.end, inner: [innerStart, node.end - tail.length], render: (t) => t });
      } else {
        sites.push({ start: decl.start, end: node.end, inner: [innerStart, node.end - tail.length], render: (t) => `${kind} ${t};` });
      }
      return;
    }
    if (!isNsCall(node, '$set')) return;
    const name = stringArg(node.arguments[0]);
    if (!name) fail(file, text, node.start, 'srv.$set without a literal name');
    const op = node.arguments.length > 2 ? stringArg(node.arguments[2]) : '=';
    const callSrc = text.slice(node.start, node.end);
    const head = `${NS}.$set('${name}', `;
    if (!callSrc.startsWith(head)) fail(file, text, node.start, 'non-canonical srv.$set head');
    if (op === '=') {
      sites.push({ start: node.start, end: node.end, inner: [node.start + head.length, node.end - 1], render: (t) => `${name} = ${t}` });
    } else if (LOGICAL_OPS.has(op)) {
      const tail = `, '${op}')`;
      if (!parent || parent.type !== 'LogicalExpression' || parent.right !== node || !callSrc.endsWith(tail)
        || text.slice(parent.start, node.start) !== `${name} ${op.slice(0, 2)} `) {
        fail(file, text, node.start, `non-canonical logical srv.$set (${op})`);
      }
      sites.push({ start: parent.start, end: parent.end, inner: [node.start + head.length, node.end - tail.length], render: (t) => `${name} ${op} ${t}` });
    } else if (UPDATE_OPS[op]) {
      sites.push({ start: node.start, end: node.end, inner: null, render: () => UPDATE_OPS[op](name) });
    } else {
      const vhead = `${head}${name} ${op.slice(0, -1)} (`;
      const tail = `), '${op}')`;
      if (!callSrc.startsWith(vhead) || !callSrc.endsWith(tail)) fail(file, text, node.start, `non-canonical compound srv.$set (${op})`);
      sites.push({ start: node.start, end: node.end, inner: [node.start + vhead.length, node.end - tail.length], render: (t) => `${name} ${op} ${t}` });
    }
  });
  return sortSites(sites);
}

// Sites are sorted by (start asc, end desc, order asc); a site's nested sites always come
// after it, so recursion scans from the parent's index + 1 (a site never renders itself, even
// when an ASI statement and its expression share one range).
function sortSites(sites) {
  return sites.sort((a, b) => a.start - b.start || b.end - a.end || (a.order || 0) - (b.order || 0));
}

function renderSpan(text, sites, start, end, fromIndex = 0) {
  const pieces = [];
  let cursor = start;
  for (let i = fromIndex; i < sites.length; i += 1) {
    const s = sites[i];
    if (s.start >= end) break;
    if (s.start < cursor || s.end > end) continue;
    pieces.push(text.slice(cursor, s.start));
    pieces.push(s.render(s.inner ? renderSpan(text, sites, s.inner[0], s.inner[1], i + 1) : ''));
    cursor = s.end;
  }
  pieces.push(text.slice(cursor, end));
  return pieces.join('');
}

// Reverse every generated site inside [from, to) of `text` (a complete, parseable JS file).
function reverseRange(text, from, to, file) {
  const sites = collectSites(text, file).filter(s => s.start >= from && s.end <= to);
  return renderSpan(text, sites, from, to);
}

function lineOffsets(text) {
  const offs = [0];
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) offs.push(i + 1);
  return offs;
}

function sectionBody(sectionText, file) {
  const lines = sectionText.split('\n');
  if (sectionText.startsWith(CSS_SECTION_HEADER)) {
    const a = lines.indexOf(CSS_PRELUDE_END);
    const b = lines.lastIndexOf(CSS_EPILOGUE_BEGIN);
    if (a < 0 || b < 0 || b <= a) throw new Error(`a4-virtual: ${file}: missing ${CSS_PRELUDE_END} / ${CSS_EPILOGUE_BEGIN} markers`);
    return lines.slice(a + 1, b).join('\n');
  }
  const a = lines.indexOf(PRELUDE_END);
  const b = lines.lastIndexOf(EPILOGUE_BEGIN);
  if (a < 0 || b < 0 || b <= a) throw new Error(`a4-virtual: ${file}: missing ${PRELUDE_END} / ${EPILOGUE_BEGIN} markers`);
  const offs = lineOffsets(sectionText);
  const from = offs[a + 1];
  const to = offs[b] - 1; // exclude the newline before the epilogue marker
  return reverseRange(sectionText, from, Math.max(from, to), file);
}

// Parse the entry's link block: [{ id, file (absolute) }] in V order of their $run lines.
function readLinkBlock(entryText, entryAbs) {
  const lines = entryText.split('\n');
  const begin = lines.findIndex(l => l.startsWith(LINK_BEGIN));
  if (begin < 0) return null;
  const end = lines.indexOf(LINK_END, begin);
  if (end < 0) throw new Error(`a4-virtual: ${entryAbs}: ${LINK_BEGIN} without ${LINK_END}`);
  const defines = new Map();
  let closure = false;
  for (let i = begin; i <= end; i += 1) {
    const m = DEFINE_RE.exec(lines[i]) || DEFINE_SECTION_RE.exec(lines[i]);
    if (m && DEFINE_SECTION_RE.test(lines[i])) closure = true;
    if (m) defines.set(m[1], path.resolve(path.dirname(entryAbs), m[2].endsWith('.js') ? m[2] : `${m[2]}.js`));
  }
  return { begin, end, defines, lines, closure };
}

// Plain sections (mode=plain: an ordinary CommonJS module, no link runtime) are imported by
//   const { // @a4-plain-begin <id>
//     a, b,
//   } = require(<quoted rel>); // @a4-plain-end
// (or `require(<quoted rel>); // @a4-plain-begin <id> @a4-plain-end` when nothing is imported).
// The placeholders are deliberately unquoted: a quoted one would match PLAIN_END_RE, so
// readLintSource would treat this comment as a real marker and try to open `<rel>.js`.
const PLAIN_BEGIN_RE = /\/\/ @a4-plain-begin ([A-Za-z0-9_./-]+)$/;
const PLAIN_END_RE = /require\('([^']+)'\); \/\/ @a4-plain-end$/;

function resolveSpecifier(entryAbs, spec) {
  return path.resolve(path.dirname(entryAbs), spec.endsWith('.js') || spec.endsWith('.css') ? spec : `${spec}.js`);
}

// Every section file an entry references (link defines + plain imports), for hashing/listing.
function listSectionFiles(entryText, entryAbs) {
  const files = [];
  const link = readLinkBlock(entryText, entryAbs);
  if (link) files.push(...link.defines.values());
  for (const l of entryText.split('\n')) {
    const m = PLAIN_END_RE.exec(l) || MOVED_RE.exec(l) || CSS_MOVED_RE.exec(l);
    if (m) files.push(resolveSpecifier(entryAbs, m[m.length - 1]));
  }
  return files;
}

// Compose from in-memory texts: { entryText, entryAbs, readSection(absPath) -> text }.
// Inline <style> extraction (tools/a4-extract-style.js): a page whose single <style> block was moved
// to a stylesheet carries one line `<link rel="stylesheet" href="..."><!-- @a4-style REL -->` at the
// block's position (REL is relative to the page). Its virtual text expands that line back into
// `<style>` + the CSS file + `</style>`, so tests, pins and lints keep reading the original page.
const STYLE_MARK = '@a4-style ';
const STYLE_LINE_RE = /^<link rel="stylesheet" href="[^"]*"><!-- @a4-style (\S+) -->$/;
function styleFiles(entryText, entryAbs) {
  if (!entryText.includes(STYLE_MARK)) return [];
  return entryText.split('\n').map(l => STYLE_LINE_RE.exec(l)).filter(Boolean).map(m => path.resolve(path.dirname(entryAbs), m[1]));
}
function expandStyleMarkers(text, entryAbs, readCss = (f) => fs.readFileSync(f, 'utf8')) {
  if (!text.includes(STYLE_MARK)) return text;
  return text.split('\n').map(l => {
    const m = STYLE_LINE_RE.exec(l);
    return m ? `<style>\n${readCss(path.resolve(path.dirname(entryAbs), m[1]))}</style>` : l;
  }).join('\n');
}

// Inverse of expandStyleMarkers for a regenerated entry: every marker line of the entry as it is
// on disk (oldEntryText) is put back in place of its expanded `<style>` block.
function collapseStyleMarkers(newText, oldEntryText, entryAbs, readCss = (f) => fs.readFileSync(f, 'utf8')) {
  if (!oldEntryText.includes(STYLE_MARK)) return newText;
  let out = newText;
  for (const line of oldEntryText.split('\n')) {
    const m = STYLE_LINE_RE.exec(line);
    if (!m) continue;
    const block = `<style>\n${readCss(path.resolve(path.dirname(entryAbs), m[1]))}</style>`;
    const at = out.indexOf(block);
    if (at < 0) throw new Error(`a4-virtual: ${entryAbs}: cannot find the expanded style block of ${m[1]} in the regenerated entry`);
    out = out.slice(0, at) + line + out.slice(at + block.length);
  }
  return out;
}

function composeVirtual({ entryText, entryAbs, readSection, linkOnly = false, lineMap = null }) {
  const link = readLinkBlock(entryText, entryAbs);
  const hasPlain = !linkOnly && entryText.includes('// @a4-plain-begin ');
  // script sections and generated asset lines reverse in the lint view too (linkOnly keeps only
  // PLAIN sections physical: they are ordinary modules)
  const hasScript = hasMoved(entryText);
  const hasAssets = (!linkOnly || hasScript) && entryText.includes('@a4-asset');
  const hasStyle = entryText.includes(STYLE_MARK);
  if (!link && !hasPlain && !hasScript && !hasAssets && !hasStyle) return { text: entryText, sections: [], split: false };
  const offs = lineOffsets(entryText);
  let headLines = [];
  let tailText = entryText;
  let defines = new Map();
  if (link) {
    // reverse $set sites in the entry (outside the link block)
    const residueFrom = offs[link.end + 1] ?? entryText.length;
    tailText = reverseRange(entryText, residueFrom, entryText.length, entryAbs);
    headLines = link.begin === 0 ? [] : entryText.slice(0, offs[link.begin] - 1).split('\n');
    defines = link.defines;
  }
  const tailLines = tailText.split('\n');
  const out = [...headLines];
  const tailBase = link ? link.end + 1 : 0; // 0-based physical index of tailLines[0]
  if (lineMap) headLines.forEach((_, i) => lineMap.push([entryAbs, i + 1]));
  const sections = [];
  const splice = (id, file, mode) => {
    const text = readSection(file);
    if (mode === 'members') mode = (MEMBER_MODE_RE.exec(text) || [])[1] || 'link';
    const body = sectionBody(text, file);
    const bodyStart = text.split('\n').indexOf(text.startsWith(CSS_SECTION_HEADER) ? CSS_PRELUDE_END : PRELUDE_END) + 2; // 1-based physical line of body line 0
    const startLine = out.length + 1;
    body.split('\n').forEach((bl, k) => { out.push(bl); if (lineMap) lineMap.push([file, bodyStart + k]); });
    sections.push({ id, file, from: startLine, to: out.length, mode });
  };
  for (let i = 0; i < tailLines.length; i += 1) {
    const l = tailLines[i];
    if (link && l.endsWith(LINK_LINE_SUFFIX)) continue;
    if (hasAssets && ASSET_LINE_RE.test(l)) continue;
    const sm = hasStyle ? STYLE_LINE_RE.exec(l) : null;
    if (sm) {
      const cssFile = path.resolve(path.dirname(entryAbs), sm[1]);
      const cssLines = fs.readFileSync(cssFile, 'utf8').replace(/\n$/, '').split('\n');
      out.push('<style>'); if (lineMap) lineMap.push([entryAbs, tailBase + i + 1]);
      cssLines.forEach((cl, k) => { out.push(cl); if (lineMap) lineMap.push([cssFile, k + 1]); });
      out.push('</style>'); if (lineMap) lineMap.push([entryAbs, tailBase + i + 1]);
      continue;
    }
    const mv = hasScript ? MOVED_RE.exec(l) : null;
    if (mv) { splice(mv[1], resolveSpecifier(entryAbs, mv[2]), 'script'); continue; }
    const cmv = hasScript ? CSS_MOVED_RE.exec(l) : null;
    if (cmv) { splice(cmv[1], path.resolve(path.dirname(entryAbs), cmv[2]), 'css'); continue; }
    const pb = linkOnly ? null : PLAIN_BEGIN_RE.exec(l);
    if (pb) {
      let j = i;
      while (j < tailLines.length && !PLAIN_END_RE.test(tailLines[j])) j += 1;
      if (j >= tailLines.length) throw new Error(`a4-virtual: ${entryAbs}: @a4-plain-begin ${pb[1]} without @a4-plain-end`);
      splice(pb[1], resolveSpecifier(entryAbs, PLAIN_END_RE.exec(tailLines[j])[1]), 'plain');
      i = j;
      continue;
    }
    const mm = link ? MEMBERS_RE.exec(l) : null;
    if (mm) {
      const file = defines.get(mm[1]);
      if (!file) throw new Error(`a4-virtual: ${entryAbs}: member marker ${mm[1]} without a $define in the link block`);
      splice(mm[1], file, 'members');
      continue;
    }
    const m = link ? RUN_RE.exec(l) : null;
    if (!m) { out.push(l); if (lineMap) lineMap.push([entryAbs, tailBase + i + 1]); continue; }
    const file = defines.get(m[1]);
    if (!file) throw new Error(`a4-virtual: ${entryAbs}: srv.$run('${m[1]}') without a $define in the link block`);
    splice(m[1], file, link.closure ? 'closure' : 'link');
  }
  const ran = new Set(sections.map(s => s.id));
  const missing = [...defines.keys()].filter(id => !ran.has(id));
  if (missing.length) throw new Error(`a4-virtual: ${entryAbs}: sections defined but never run: ${missing.join(', ')}`);
  return { text: out.join('\n'), sections, split: sections.length > 0, kind: link && link.closure ? 'closure' : null };
}

const memo = new Map(); // entryAbs -> { key, result }

function cacheDir() {
  return path.join(os.tmpdir(), 'a4-virtual-cache');
}

// Read the virtual source of an entry file on disk. Cached in-process and on disk by the
// content hash of the entry and every section file, so ~hundreds of test processes reading
// server.js pay the reconstruction (~0.5 s) once.
function readVirtualSource(entryPath, { withSections = false } = {}) {
  const entryAbs = path.resolve(entryPath);
  const entryText = fs.readFileSync(entryAbs, 'utf8');
  const files = listSectionFiles(entryText, entryAbs);
  const styles = styleFiles(entryText, entryAbs);
  if (!files.length && !entryText.includes('@a4-asset') && !styles.length) {
    return withSections ? { text: entryText, sections: [], split: false } : entryText;
  }
  const hash = crypto.createHash('sha256').update(entryText);
  const sectionTexts = new Map();
  for (const file of [...files].sort()) {
    const t = fs.readFileSync(file, 'utf8');
    sectionTexts.set(file, t);
    hash.update('\0').update(file).update('\0').update(t);
  }
  for (const file of styles) hash.update('\0style\0').update(file).update('\0').update(fs.readFileSync(file, 'utf8'));
  const key = hash.digest('hex');
  const hit = memo.get(entryAbs);
  if (hit && hit.key === key) return withSections ? hit.result : hit.result.text;
  let result = null;
  const diskPath = path.join(cacheDir(), `${key}.json`);
  try {
    result = JSON.parse(fs.readFileSync(diskPath, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  if (!result) {
    result = composeVirtual({ entryText, entryAbs, readSection: (f) => sectionTexts.get(f) ?? fs.readFileSync(f, 'utf8') });
    try {
      fs.mkdirSync(cacheDir(), { recursive: true });
      const tmp = `${diskPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(result));
      fs.renameSync(tmp, diskPath);
    } catch (error) {
      /* expected: the disk cache is an optimization; an unwritable tmpdir only costs time */
      void error;
    }
  }
  memo.set(entryAbs, { key, result });
  return withSections ? result : result.text;
}

// Drop-in for `fs.readFileSync(file, 'utf8')` in LINTS (docs/contributing/split-files.md): a
// file that is the entry of LINK sections reads as its link-virtual text (sections spliced
// back, generated link code reversed), so every site a lint finds or ledgers keeps its
// original file attribution and line text; plain sections stay real files (they are ordinary
// modules and are scanned -- and ledgered -- under their own path). Anything else: raw text.
const lintMemo = new Map(); // abs -> { mtimeMs, size, text }
function readLintSource(file) {
  const abs = path.resolve(file);
  const raw = fs.readFileSync(abs, 'utf8');
  // A link section's code is part of its entry's link-virtual text: reading it as '' keeps every
  // lint (and walker) from counting it twice or attributing it to the section path.
  if (raw.startsWith(CSS_SECTION_HEADER)) return '';
  if (raw.startsWith(SECTION_HEADER) && !/^\/\/ @a4-section \S+ mode=plain/.test(raw.slice(0, 400))) return '';
  const script = hasMoved(raw);
  const styles = styleFiles(raw, abs);
  if (!raw.includes(LINK_BEGIN) && !script && !styles.length) return raw;
  const link = readLinkBlock(raw, abs);
  if (!link && !script && !styles.length) return raw;
  const sectionFiles = [...(link ? link.defines.values() : []), ...(script ? listSectionFiles(raw, abs).filter(f => !(link && [...link.defines.values()].includes(f))) : [])];
  const parts = [...sectionFiles, ...styles].map(f => [f, fs.readFileSync(f, 'utf8')]);
  const key = crypto.createHash('sha256').update(raw).update(JSON.stringify(parts)).digest('hex');
  const hit = lintMemo.get(abs);
  if (hit && hit.key === key) return hit.text;
  const texts = new Map(parts);
  const { text } = composeVirtual({ entryText: raw, entryAbs: abs, readSection: (f) => texts.get(f) ?? fs.readFileSync(f, 'utf8'), linkOnly: true });
  lintMemo.set(abs, { key, text });
  return text;
}

// Files a lint should NOT scan physically because their code is already scanned through the
// entry's link-virtual text (prevents double counting when a lint's roots cover server/).
function isLinkSectionFile(file) {
  let head = '';
  try { head = fs.readFileSync(file, 'utf8').slice(0, 400); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  return head.startsWith(CSS_SECTION_HEADER) || (head.startsWith(SECTION_HEADER) && !/^\/\/ @a4-section \S+ mode=plain/.test(head));
}

module.exports = {
  NS,
  readLintSource,
  expandStyleMarkers,
  collapseStyleMarkers,
  isLinkSectionFile,
  LINK_BEGIN,
  LINK_END,
  LINK_LINE_SUFFIX,
  PRELUDE_END,
  EPILOGUE_BEGIN,
  SECTION_HEADER,
  RUN_RE,
  DEFINE_RE,
  DEFINE_SECTION_RE,
  MOVED_RE,
  MEMBERS_RE,
  MEMBER_MODE_RE,
  CSS_MOVED_RE,
  CSS_SECTION_HEADER,
  CSS_PRELUDE_END,
  CSS_EPILOGUE_BEGIN,
  isSectionText,
  hasMoved,
  ASSET_LINE_RE,
  assetLineKey,
  STEP_PREFIX,
  STEP_SUFFIX,
  composeVirtual,
  listSectionFiles,
  PLAIN_BEGIN_RE,
  PLAIN_END_RE,
  readVirtualSource,
  renderSpan,
  sortSites,
  reverseRange,
  sectionBody,
  readLinkBlock,
  lineOffsets,
  parseLoose,
  walk,
  isNsCall,
};
