#!/usr/bin/env node
'use strict';

// Cross-package require codemod + lint (OSS decision A3 follow-up).
//
// Inside packages/<a> a require of a file that lives in packages/<b> must use the workspace package
// name (`@memda/<b>/<subpath>`), never a relative path that climbs out of the package
// (`../shared/x`, `../../agent/y`). Requires inside one package stay relative.
//
//   node tools/rewrite-cross-package-requires.js --check     exit 1 if any cross-package relative require remains
//   node tools/rewrite-cross-package-requires.js --write     rewrite them in place
//   node tools/rewrite-cross-package-requires.js --report    also list non-require strings that name another package
//                                                            by relative path (path.join(__dirname,'../shared'), ...);
//                                                            these are never rewritten (file-copy closures, spawn
//                                                            paths, lint configs), only reported
//   --root <dir>   repository root (default: the parent of tools/)
//   --package <dir>  only scan files of that workspace package (a path, e.g. `.` from packages/ctm; the package
//                  lint chains pass it so each chain checks its own files)
//
// What is rewritten: string-literal arguments of require(...), require.resolve(...), import(...) and the
// source of static `import ... from` / `export ... from` (also a template literal without substitutions) in
// every .js/.cjs/.mjs file under packages/. What is flagged but never rewritten: the same edge spelled
// require(path.join|resolve(__dirname, '..', '<pkg>', ...)) with all-literal segments (allowlist specifier:
// the call's exact source text). Resolution base:
//   - ordinary files: the file's own directory;
//   - A4 split sections in link/class/object mode: the ENTRY's directory (the section runs through
//     srv.$require, a require bound to the entry);
//   - A4 split sections in plain mode: the section file's own directory (they are real modules);
//   - browser script/closure sections and css parts hold no CommonJS requires and are skipped.
// The generated module-link line of split entries is a plain `require('../shared/module-link')` and is
// rewritten like any other; tools/lib/a4-split.js emits the same package form, so `split-section.js
// rebuild` and `check-all` agree with the result.
//
// Exemptions: lint/cross-package-requires.allow.json lists {file, specifier, reason} entries for requires that
// MUST stay relative (a bootstrap module that has to resolve against its own payload root, with no node_modules
// links). An entry that no longer matches a require is itself a failure (stale exemption).
//
// Targets that do not exist on disk are left alone and listed as "unresolved" (mock ids, typos).

const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const acorn = require('acorn');

const SECTION_RE = /^\/\/ @a4-section (\S+)( mode=(\w+))?/;
const MOVED_FROM_RE = /moved verbatim from (\S+) /;

function parseArgs(argv) {
  const out = { root: path.resolve(__dirname, '..'), mode: 'check', report: false, only: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--root') out.root = path.resolve(argv[++i]);
    else if (a === '--package') out.only = path.resolve(argv[++i]);
    else if (a === '--check') out.mode = 'check';
    else if (a === '--write') out.mode = 'write';
    else if (a === '--report') out.report = true;
    else throw new Error(`unknown argument ${a}`);
  }
  return out;
}

function workspacePackages(root) {
  const dir = path.join(root, 'packages');
  const map = new Map(); // dir name -> package name
  for (const name of fs.readdirSync(dir)) {
    const pj = path.join(dir, name, 'package.json');
    if (!fs.existsSync(pj)) continue;
    const pkg = JSON.parse(fs.readFileSync(pj, 'utf8'));
    if (typeof pkg.name === 'string' && pkg.name.startsWith('@memda/')) map.set(name, pkg.name);
  }
  return map;
}

function walkFiles(dir, base, out) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === '.git') continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(full, base, out);
    else if (ent.isFile()) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}

function listFiles(root) {
  let all;
  try {
    // tracked + untracked-but-not-ignored, so a rewrite sees new files before they are committed
    all = cp.execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', 'packages'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] })
      .split('\0').filter(Boolean);
  } catch (_) {
    all = walkFiles(path.join(root, 'packages'), root, []); // not a git checkout (fixtures)
  }
  return all.filter(f => /\.(js|cjs|mjs)$/.test(f) && !f.split('/').includes('node_modules'));
}

function parse(text) {
  const base = { ecmaVersion: 'latest', allowReturnOutsideFunction: true, allowHashBang: true, allowAwaitOutsideFunction: true };
  try { return acorn.parse(text, { ...base, sourceType: 'script' }); } catch (e1) {
    try { return acorn.parse(text, { ...base, sourceType: 'module' }); } catch (e2) { e1.message += ' (also failed as module)'; throw e1; }
  }
}

function walk(node, fn) {
  if (!node || typeof node.type !== 'string') return;
  fn(node);
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end') continue;
    const v = node[key];
    if (Array.isArray(v)) { for (const c of v) if (c && typeof c.type === 'string') walk(c, fn); } else if (v && typeof v.type === 'string') walk(v, fn);
  }
}

function resolutionDir(absFile, text) {
  const head = text.slice(0, 600);
  const m = SECTION_RE.exec(head);
  if (!m) return path.dirname(absFile);
  const mode = m[3] || 'link';
  if (mode === 'plain') return path.dirname(absFile);
  if (mode === 'script' || mode === 'closure' || mode === 'css') return null; // browser: no CommonJS requires
  const mv = MOVED_FROM_RE.exec(head.split('\n').slice(0, 3).join(' '));
  if (!mv) return path.dirname(absFile);
  return path.dirname(path.resolve(path.dirname(absFile), mv[1]));
}

function exists(target) {
  const tries = [target, `${target}.js`, `${target}.json`, `${target}.cjs`, `${target}.mjs`, `${target}.node`];
  return tries.some((t) => { try { return fs.statSync(t) && true; } catch (_) { return false; } });
}

function ownerOf(absPath, root, pkgs) {
  const rel = path.relative(path.join(root, 'packages'), absPath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const seg = rel.split(path.sep)[0];
  return pkgs.has(seg) ? seg : null;
}

// `path.join(__dirname, 'a', '..')` / `path.resolve(__dirname, ...)` whose every other argument is a
// string literal -> { segments }; anything else -> null.
function literalPathCall(node) {
  if (!node || node.type !== 'CallExpression') return null;
  const c = node.callee;
  if (c.type !== 'MemberExpression' || c.computed || c.object.type !== 'Identifier' || c.object.name !== 'path'
    || c.property.type !== 'Identifier' || !['join', 'resolve'].includes(c.property.name)) return null;
  const [first, ...rest] = node.arguments;
  if (!first || first.type !== 'Identifier' || first.name !== '__dirname' || !rest.length) return null;
  const segments = [];
  for (const a of rest) {
    if (a.type === 'Literal' && typeof a.value === 'string') segments.push(a.value);
    else if (a.type === 'TemplateLiteral' && a.expressions.length === 0) segments.push(a.quasis[0].value.cooked);
    else return null;
  }
  return { segments };
}

function loadAllow(root) {
  const file = path.join(root, 'lint', 'cross-package-requires.allow.json');
  if (!fs.existsSync(file)) return [];
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const e of parsed.allow || []) {
    if (!e.file || !e.specifier || !e.reason) throw new Error(`${file}: every allow entry needs file, specifier and reason`);
  }
  return parsed.allow || [];
}

function scan(root, only = null) {
  const allow = loadAllow(root);
  const allowUsed = new Set();
  const pkgs = workspacePackages(root);
  const edits = []; // { file, start, end, quote, spec, next, line }
  const unresolved = [];
  const parseErrors = [];
  const nonRequire = [];
  const dynamic = []; // { file, line, spec, next }: require(path.join/resolve(__dirname, <literals>)) across packages
  const files = listFiles(root).filter((f) => !only || path.join(root, f).startsWith(`${only}${path.sep}`));
  const needle = new RegExp(`(?:\\.\\./)+(?:${[...pkgs.keys()].join('|')})(?![\\w-])`);
  for (const rel of files) {
    const abs = path.join(root, rel);
    const text = fs.readFileSync(abs, 'utf8');
    const myPkg = ownerOf(abs, root, pkgs);
    const baseDir = resolutionDir(abs, text);
    if (baseDir === null) continue;
    let ast;
    try { ast = parse(text); } catch (error) { parseErrors.push(`${rel}: ${error.message}`); continue; }
    const consumed = new Set(); // literal starts handled as requires
    walk(ast, (node) => {
      let arg = null;
      if (node.type === 'ImportExpression' || node.type === 'ImportDeclaration'
        || ((node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') && node.source)) {
        arg = node.source; // import('../x'), import x from '../x', export ... from '../x'
      } else if (node.type === 'CallExpression') {
        const c = node.callee;
        const isReq = (c.type === 'Identifier' && c.name === 'require')
          || (c.type === 'MemberExpression' && !c.computed && c.object.type === 'Identifier' && c.object.name === 'require'
            && c.property.type === 'Identifier' && c.property.name === 'resolve');
        if (!isReq || !node.arguments.length) return;
        arg = node.arguments[0];
      } else return;
      if (!arg) return;
      const pathCall = literalPathCall(arg);
      if (pathCall) {
        // require(path.join/resolve(__dirname, '..', '<pkg>', ...)) with all-literal segments: the same
        // cross-package edge spelled dynamically. Not rewritten (the author picks the package name or an
        // allowlisted relative literal); --check fails on it.
        const target = path.resolve(baseDir, ...pathCall.segments); // baseDir: link sections alias __dirname to the entry
        const owner = ownerOf(target, root, pkgs);
        if (owner === null || owner === myPkg) return;
        const spec = text.slice(arg.start, arg.end);
        const line = text.slice(0, arg.start).split('\n').length;
        const allowed = allow.findIndex((e) => e.file === rel && e.specifier === spec);
        if (allowed >= 0) { allowUsed.add(allowed); return; }
        const sub = path.relative(path.join(root, 'packages', owner), target).split(path.sep).join('/');
        dynamic.push({ file: rel, line, spec, next: sub ? `${pkgs.get(owner)}/${sub}` : pkgs.get(owner) });
        return;
      }
      let spec = null;
      if (arg.type === 'Literal' && typeof arg.value === 'string') spec = arg.value;
      else if (arg.type === 'TemplateLiteral' && arg.expressions.length === 0 && arg.quasis.length === 1) spec = arg.quasis[0].value.cooked;
      if (spec === null) return;
      consumed.add(arg.start);
      if (!spec.startsWith('./') && !spec.startsWith('../')) return;
      const target = path.resolve(baseDir, spec);
      const owner = ownerOf(target, root, pkgs);
      if (owner === null || owner === myPkg) return;
      const line = text.slice(0, arg.start).split('\n').length;
      const allowed = allow.findIndex((e) => e.file === rel && e.specifier === spec);
      if (allowed >= 0) { allowUsed.add(allowed); return; }
      if (!exists(target)) { unresolved.push(`${rel}:${line}: ${spec}`); return; }
      const sub = path.relative(path.join(root, 'packages', owner), target).split(path.sep).join('/');
      const next = sub ? `${pkgs.get(owner)}/${sub}` : pkgs.get(owner);
      const quote = text[arg.start];
      edits.push({ file: rel, start: arg.start, end: arg.end, quote, spec, next, line });
    });
    // non-require strings / comments that name another package by relative path
    const lines = text.split('\n');
    const handledLines = new Set([...edits.filter(e => e.file === rel).map(e => e.line), ...dynamic.filter(d => d.file === rel).map(d => d.line), ...unresolved.filter(u => u.startsWith(`${rel}:`)).map(u => Number(u.split(':')[1]))]);
    lines.forEach((ln, i) => {
      if (!needle.test(ln)) return;
      if (handledLines.has(i + 1)) return;
      nonRequire.push(`${rel}:${i + 1}: ${ln.trim().slice(0, 160)}`);
    });
  }
  const inScope = new Set(files);
  const staleAllow = allow.filter((e, i) => inScope.has(e.file) && !allowUsed.has(i)).map((e) => `${e.file}: '${e.specifier}'`);
  return { pkgs, edits, dynamic, unresolved, parseErrors, nonRequire, files, staleAllow, allowed: allowUsed.size };
}

function apply(root, edits) {
  const byFile = new Map();
  for (const e of edits) { if (!byFile.has(e.file)) byFile.set(e.file, []); byFile.get(e.file).push(e); }
  for (const [rel, list] of byFile) {
    const abs = path.join(root, rel);
    let text = fs.readFileSync(abs, 'utf8');
    list.sort((a, b) => b.start - a.start);
    for (const e of list) {
      const q = e.quote === '`' ? '`' : e.quote;
      text = `${text.slice(0, e.start)}${q}${e.next}${q}${text.slice(e.end)}`;
    }
    fs.writeFileSync(abs, text);
  }
}

function main(argv) {
  const args = parseArgs(argv);
  const r = scan(args.root, args.only);
  const nFiles = new Set(r.edits.map(e => e.file)).size;
  if (args.report) {
    process.stdout.write(`[cross-package-requires] non-require strings naming another package (left unchanged): ${r.nonRequire.length}\n`);
    for (const l of r.nonRequire) process.stdout.write(`  ${l}\n`);
  }
  for (const l of r.unresolved) process.stdout.write(`[cross-package-requires] unresolved target (left unchanged): ${l}\n`);
  for (const l of r.parseErrors) process.stdout.write(`[cross-package-requires] could not parse (skipped): ${l}\n`);
  if (args.mode === 'write') {
    apply(args.root, r.edits);
    process.stdout.write(`[cross-package-requires] rewrote ${r.edits.length} require(s) in ${nFiles} file(s)\n`);
    return 0;
  }
  if (r.staleAllow.length) {
    process.stderr.write(`[cross-package-requires] FAIL: stale entries in lint/cross-package-requires.allow.json (no such require any more):\n  ${r.staleAllow.join('\n  ')}\n`);
    return 1;
  }
  if (r.dynamic.length) {
    process.stderr.write(`[cross-package-requires] FAIL: ${r.dynamic.length} cross-package require(s) built with path.join/resolve(__dirname, ...); require the @memda/<package>/... name (or allowlist a relative literal with a reason):\n`);
    for (const d of r.dynamic.slice(0, 40)) process.stderr.write(`  ${d.file}:${d.line}: ${d.spec} -> '${d.next}'\n`);
  }
  if (r.edits.length || r.dynamic.length) {
    if (!r.edits.length) return 1;
    process.stderr.write(`[cross-package-requires] FAIL: ${r.edits.length} cross-package relative require(s) in ${nFiles} file(s); use the @memda/<package>/... name:\n`);
    for (const e of r.edits.slice(0, 40)) process.stderr.write(`  ${e.file}:${e.line}: '${e.spec}' -> '${e.next}'\n`);
    if (r.edits.length > 40) process.stderr.write(`  ... and ${r.edits.length - 40} more\n`);
    process.stderr.write('  fix: node tools/rewrite-cross-package-requires.js --write (then split-section.js rebuild for split entries)\n');
    return 1;
  }
  process.stdout.write(`[cross-package-requires] ok: no cross-package relative requires (${r.files.length} files scanned, ${r.allowed} allowed exemption(s))\n`);
  return 0;
}

if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (error) {
    process.stderr.write(`[cross-package-requires] ${error.message}\n`);
    process.exitCode = 2;
  }
}

module.exports = { scan, resolutionDir };
