'use strict';

// A4 browser support for tools/split-section.js (docs/contributing/split-files.md, frontend recipe):
//
//   closureContainer(V)   closure mode: locate the module closure of a browser IIFE / UMD factory
//                         file (e.g. js/memda-session.js, m/app.js) and build a "pseudo program":
//                         V with every character outside the closure body blanked (newlines kept),
//                         so tools/lib/a4-split.js analyzes the closure body exactly like a CommonJS
//                         module -- same offsets, same V line numbers.
//   publicKey(file)       the file's path relative to its package's public/ dir ("js/x.js"): the
//                         URL path the browser loads it under and the link-runtime registry key.
//   syncHost(...)         generated asset lines: before every line of a host file (an HTML page or a
//                         service-worker precache list) that references a split browser entry, one
//                         copy of that line per section script, the entry path replaced by the
//                         section path, suffixed `<!-- @a4-asset KEY -->` (HTML) or
//                         `// @a4-asset KEY` (JS); plus one link-runtime line per host file
//                         (`@a4-asset-runtime`) before the first closure entry's lines. A pure
//                         function of (host text without generated lines, split entries).

const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const { parse, buildScopes, patternNames } = require('./a4-scope');
const V = require('./a4-virtual');

const RUNTIME_PUBLIC = 'js/a4-module-link.js';

class BrowserSplitError extends Error {}

function lineOfOffset(text, off) {
  let n = 1;
  for (let i = 0; i < off; i += 1) if (text.charCodeAt(i) === 10) n += 1;
  return n;
}

function isFn(node) {
  return node && (node.type === 'FunctionExpression' || node.type === 'FunctionDeclaration' || node.type === 'ArrowFunctionExpression');
}

// The closure: the function (expression, declaration or arrow with a block body) that is not
// nested in another function and has the largest body; it must hold >= 50% of the file's lines.
function closureContainer(vText, { containerLine } = {}) {
  const ast = parse(vText);
  const candidates = [];
  (function visit(node, depth) {
    if (!node || typeof node.type !== 'string') return;
    const fn = isFn(node);
    if (fn && depth === 0 && node.body.type === 'BlockStatement') candidates.push(node);
    for (const k of Object.keys(node)) {
      if (k === 'loc') continue;
      const c = node[k];
      if (Array.isArray(c)) { for (const x of c) visit(x, depth + (fn ? 1 : 0)); } else if (c && typeof c.type === 'string') visit(c, depth + (fn ? 1 : 0));
    }
  })(ast, 0);
  let fnNode = null;
  if (containerLine) {
    fnNode = candidates.find(c => c.body.loc.start.line === containerLine) || null;
    if (!fnNode) throw new BrowserSplitError(`no top-level function body opens on line ${containerLine}`);
  } else {
    for (const c of candidates) if (!fnNode || c.body.end - c.body.start > fnNode.body.end - fnNode.body.start) fnNode = c;
  }
  const totalLines = vText.split('\n').length;
  if (!fnNode) throw new BrowserSplitError('closure mode: the file has no top-level function (IIFE / factory) to split');
  const span = fnNode.body.loc.end.line - fnNode.body.loc.start.line + 1;
  if (span * 2 < totalLines) {
    throw new BrowserSplitError(`closure mode: the largest top-level function body (lines ${fnNode.body.loc.start.line}-${fnNode.body.loc.end.line}) holds < 50% of the file -- a flat classic script: use --mode script`);
  }
  const open = fnNode.body.start; // '{'
  const close = fnNode.body.end - 1; // '}'
  const restOfOpenLine = vText.slice(open + 1, vText.indexOf('\n', open) < 0 ? vText.length : vText.indexOf('\n', open)).trim();
  if (restOfOpenLine && !restOfOpenLine.startsWith('//')) throw new BrowserSplitError('closure mode: code follows the closure\'s opening `{` on the same line');
  const closeLineStart = vText.lastIndexOf('\n', close - 1) + 1;
  if (vText.slice(closeLineStart, close).trim()) throw new BrowserSplitError('closure mode: code precedes the closure\'s closing `}` on its line');
  // the last body statement may be `return api;` -- the final link check goes before it
  const body = fnNode.body.body;
  let finalAt = closeLineStart;
  const last = body[body.length - 1];
  if (last && last.type === 'ReturnStatement') {
    const ls = vText.lastIndexOf('\n', last.start - 1) + 1;
    if (vText.slice(ls, last.start).trim()) throw new BrowserSplitError('closure mode: code precedes the closure\'s final `return` on its line');
    finalAt = ls;
  }
  const blank = (t) => t.replace(/[^\n]/g, ' ');
  const pseudo = blank(vText.slice(0, open + 1)) + vText.slice(open + 1, close) + blank(vText.slice(close));
  const scopes = buildScopes(ast);
  const outerNames = new Set(scopes.programScope.names.keys());
  if (fnNode.id) outerNames.add(fnNode.id.name);
  const params = fnNode.params.flatMap(p => patternNames(p));
  const directives = ast.body.filter(st => st.type === 'ExpressionStatement' && st.directive);
  return {
    pseudoText: pseudo,
    bodyStart: open + 1,
    bodyEnd: close,
    headEndLine: fnNode.body.loc.start.line,
    finalAt,
    params,
    fnNode,
    outerNames,
    outerStrict: directives.some(d => d.directive === 'use strict'),
  };
}

function findUp(start, predicate) {
  let dir = start;
  for (;;) {
    if (predicate(dir)) return dir;
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

// <package>/public for a file under it (else null).
function publicRoot(file) {
  return findUp(path.dirname(path.resolve(file)), d => path.basename(d) === 'public' && fs.existsSync(path.join(path.dirname(d), 'package.json')));
}

function publicKey(file) {
  const root = publicRoot(file);
  return root ? path.relative(root, path.resolve(file)).split(path.sep).join('/') : path.basename(file);
}

function relSpec(fromFile, toFile) {
  let rel = path.relative(path.dirname(fromFile), toFile).split(path.sep).join('/');
  if (!rel.startsWith('.')) rel = `./${rel}`;
  return rel;
}

// ------------------------------------------------------------------------------------------
// asset lines

function isCommentLine(line) {
  const t = line.trim();
  return t.startsWith('//') || t.startsWith('*') || t.startsWith('/*') || t.startsWith('<!--');
}

// Every quoted URL in `line` that resolves (from `hostKey`, a public key) to `targetKey`.
function urlRefs(line, hostKey, targetKey) {
  const out = [];
  const re = /(["'])([^"'\s<>]+)\1/g;
  let m;
  const hostDir = path.posix.dirname(hostKey);
  while ((m = re.exec(line))) {
    const raw = m[2];
    const q = raw.indexOf('?');
    const p = q < 0 ? raw : raw.slice(0, q);
    if (!p.endsWith(path.posix.extname(targetKey))) continue;
    const abs = p.startsWith('/');
    const resolved = abs ? p.slice(1) : path.posix.normalize(path.posix.join(hostDir === '.' ? '' : hostDir, p));
    if (resolved === targetKey) out.push({ start: m.index + 1, end: m.index + 1 + p.length, abs });
  }
  return out;
}

function urlFor(hostKey, targetKey, abs) {
  if (abs) return `/${targetKey}`;
  const hostDir = path.posix.dirname(hostKey);
  return hostDir === '.' ? targetKey : path.posix.relative(hostDir, targetKey);
}

const ARRAY_ELEMENT_RE = /^\s*(["'])[^"']+\1,?\s*$/;
const SCRIPT_TAG_G = /<script\b[^>]*\bsrc=(["'])[^"']+\1[^>]*><\/script>/g;
const LINK_TAG_G = /<link\b[^>]*\bhref=(["'])[^"']+\1[^>]*>/gi;

// The one tag of an HTML host line that carries `ref`, or null when the line is not usable. A line
// may carry several tags (`<script src=a></script><script src=b></script>` -- the tools source writes
// some lines that way): it is usable when it is only whitespace and complete tags of the entry's
// kind, and exactly one of them holds the reference. The generated asset lines go on lines BEFORE the
// host line, so they load before every tag on it: that keeps the load order only when the
// referencing tag is the line's first, or when the entry is closure mode (its section files only
// register factories with the module-link runtime, so loading them earlier changes nothing). A
// stylesheet or a script-mode entry whose tag is not first is refused with that reason.
function hostTag(line, ref, kind) {
  const re = new RegExp((kind === 'css' ? LINK_TAG_G : SCRIPT_TAG_G).source, kind === 'css' ? 'gi' : 'g');
  const tags = [];
  for (let m = re.exec(line); m; m = re.exec(line)) tags.push({ start: m.index, end: m.index + m[0].length });
  let rest = '';
  let pos = 0;
  for (const t of tags) { rest += line.slice(pos, t.start); pos = t.end; }
  rest += line.slice(pos);
  if (!tags.length || rest.trim()) return { tag: null, reason: 'not a lone' };
  const hit = tags.filter((t) => ref.start >= t.start && ref.end <= t.end);
  if (hit.length !== 1) return { tag: null, reason: 'not a lone' };
  if (hit[0] !== tags[0] && kind !== 'closure') return { tag: null, reason: 'not the first' };
  return { tag: hit[0], reason: null };
}

function derive(line, ref, hostKey, targetKey, isHtml, marker) {
  let text = line.slice(0, ref.start) + urlFor(hostKey, targetKey, ref.abs) + line.slice(ref.end);
  if (isHtml) return `${text.replace(/\s+$/, '')}<!-- ${marker} -->`;
  text = text.replace(/\s+$/, '');
  if (!text.endsWith(',')) text += ',';
  return `${text} // ${marker}`;
}

// entries: [{ key, kind: 'closure'|'script', sections: [publicKey...] }] -- the split browser
// entries whose asset lines this host carries (never the host's own script-mode sections: those
// are part of the host's generated entry text, key === ownKey, and are kept as they are).
function syncHost(text, hostAbs, entries, { ownKey = null } = {}) {
  const hostKey = publicKey(hostAbs);
  const isHtml = /\.html?$/.test(hostAbs);
  const lines = text.split('\n').filter((l) => {
    const k = V.assetLineKey(l);
    return k === null || (k !== '<runtime>' && k === ownKey);
  });
  const out = [];
  let runtimeDone = false;
  const problems = [];
  lines.forEach((line, i) => {
    if (!isCommentLine(line) && V.assetLineKey(line) === null) {
      for (const e of entries) {
        if (e.key === ownKey) continue;
        const refs = urlRefs(line, hostKey, e.key);
        if (!refs.length) continue;
        const css = e.kind === 'css';
        let src = line;
        let ref = refs[0];
        let reason = 'not a lone';
        let shapeOk = refs.length === 1 && !isHtml && ARRAY_ELEMENT_RE.test(line);
        if (refs.length === 1 && isHtml) {
          const h = hostTag(line, ref, e.kind);
          reason = h.reason || reason;
          if (h.tag) {
            // derive from the referencing tag alone, at the line's indent
            const indent = /^\s*/.exec(line)[0];
            src = indent + line.slice(h.tag.start, h.tag.end);
            ref = { ...ref, start: ref.start - h.tag.start + indent.length, end: ref.end - h.tag.start + indent.length };
            shapeOk = true;
          }
        }
        if (!shapeOk) {
          problems.push(`${path.relative(process.cwd(), hostAbs)}:${i + 1} references ${e.key} but is ${reason === 'not the first' ? 'not the first' : 'not a lone'} ${isHtml ? (css ? '<link href> tag' : '<script src> tag') : 'array-element string'} line -- put the reference on its own line first`);
          continue;
        }
        if (e.kind === 'closure' && !runtimeDone) {
          out.push(derive(src, ref, hostKey, RUNTIME_PUBLIC, isHtml, '@a4-asset-runtime'));
          runtimeDone = true;
        }
        for (const s of e.sections) out.push(derive(src, ref, hostKey, s, isHtml, `@a4-asset ${e.key}`));
      }
    }
    out.push(line);
  });
  if (problems.length) throw new BrowserSplitError(problems.join('\n  '));
  return out.join('\n');
}

function gitFiles(root, patterns) {
  try {
    return cp.execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z', '--', ...patterns], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 })
      .split('\0').filter(Boolean).map(f => path.join(root, f));
  } catch (error) {
    if (error.status === 128) { // not a git checkout (test fixtures): walk the tree
      const out = [];
      (function walk(d) {
        for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
          if (ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
          const p = path.join(d, ent.name);
          if (ent.isDirectory()) walk(p); else if (/\.(?:html?|js|css)$/.test(ent.name)) out.push(p);
        }
      })(root);
      return out;
    }
    throw error;
  }
}

// Every split browser entry under <pub> and every host file (html/js that carries asset lines or
// may reference an entry). `override` = { entryAbs, kind, sectionFiles } for the entry being built.
function scanPublic(pub, override) {
  const files = gitFiles(pub, ['*.html', '*.htm', '*.js', '*.css']).filter(f => !f.includes(`${path.sep}vendor${path.sep}`));
  const entries = new Map();
  const texts = new Map();
  for (const f of files) {
    let t;
    try { t = fs.readFileSync(f, 'utf8'); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (/\.css$/.test(f)) { // stylesheets are never hosts; a css-mode entry lists its part files
      if (V.hasMoved(t)) entries.set(f, { abs: f, key: publicKey(f), kind: 'css', sections: V.listSectionFiles(t, f) });
      continue;
    }
    texts.set(f, t);
    const link = t.includes(V.LINK_BEGIN) ? V.readLinkBlock(t, f) : null;
    if (link && link.closure) entries.set(f, { abs: f, key: publicKey(f), kind: 'closure', sections: [...link.defines.values()] });
    else if (/\.js$/.test(f) && t.includes('// @a4-moved ')) entries.set(f, { abs: f, key: publicKey(f), kind: 'script', sections: V.listSectionFiles(t, f) });
  }
  if (override) {
    if (override.sectionFiles.length) entries.set(override.entryAbs, { abs: override.entryAbs, key: publicKey(override.entryAbs), kind: override.kind, sections: override.sectionFiles });
    else entries.delete(override.entryAbs);
  }
  const sectionSet = new Set([...entries.values()].flatMap(e => e.sections));
  for (const [f, t] of texts) if (/\.html?$/.test(f) && t.includes('// @a4-moved ')) for (const x of V.listSectionFiles(t, f)) sectionSet.add(x);
  const list = [...entries.values()].map(e => ({ ...e, sections: e.sections.map(publicKey) }));
  return { entries: list, texts, sectionSet };
}

// Host files to (re)write for a build of `entryAbs` (or all hosts with `all`): Map(file -> text).
// `generated` = Map of files the build already produced (their text wins over disk).
function hostUpdates(entryAbs, kind, sectionFiles, generated) {
  const pub = publicRoot(entryAbs);
  if (!pub) return new Map();
  const { entries, texts, sectionSet } = scanPublic(pub, { entryAbs: path.resolve(entryAbs), kind, sectionFiles });
  const key = publicKey(entryAbs);
  const out = new Map();
  for (const [f, disk] of texts) {
    if (sectionSet.has(f)) continue;
    if (f === path.resolve(entryAbs) && !/\.html?$/.test(f)) continue;
    const text = generated.has(f) ? generated.get(f) : disk;
    if (!generated.has(f) && !text.includes('@a4-asset') && !text.includes(path.posix.basename(key))) continue;
    const ownKey = /\.html?$/.test(f) && text.includes('// @a4-moved ') ? publicKey(f) : null;
    const next = syncHost(text, f, entries, { ownKey });
    if (next !== disk || generated.has(f)) out.set(f, next);
  }
  return out;
}

module.exports = {
  BrowserSplitError,
  RUNTIME_PUBLIC,
  closureContainer,
  publicRoot,
  publicKey,
  relSpec,
  syncHost,
  hostUpdates,
  scanPublic,
  urlRefs,
  lineOfOffset,
};
