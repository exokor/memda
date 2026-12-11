#!/usr/bin/env node
'use strict';

// A4 split-section codemod (docs/contributing/split-files.md). Moves a contiguous V-line range of a large CommonJS file into
// its own section file, verbatim, linked through packages/ctm/lib/module-link.js.
//
//   node tools/split-section.js analyze <entry> --from N --to M [--out F] [--id ID]   (dry run + report)
//   node tools/split-section.js apply   <entry> --from N --to M --out F [--id ID] [--mode link|plain|closure|script|class|object]
//   node tools/split-section.js rebuild <entry> [--check]      regenerate every generated part
//   node tools/split-section.js unsplit <entry> --id ID        fold a section back into the entry
//   node tools/split-section.js virtual <entry> [--out F]      print the virtual (pre-split) text
//   node tools/split-section.js outline <entry> [--chunk N]    top-level statements (of the module
//                                                               closure / inline scripts) by V line,
//                                                               with suggested cut points every ~N lines
//                                                               (--members: members of each big class /
//                                                               literal, for --mode class|object)
//   node tools/split-section.js apply   <style.css> --max N [--dir D]          css mode: cut the stylesheet into
//                                                               parts of <= N lines (analyze = dry run)
//   node tools/split-section.js where   <entry>:<V line>       map a V line (lint output) to file:line
//                                                              (also: where <entry> <V line>...)
//   node tools/split-section.js verify  <entry> --against REF  virtual text == `git show REF:entry`
//   node tools/split-section.js check-all [--root DIR]         lint: every split entry is up to date
//   node tools/split-section.js merge-resolve <entry>          resolve a conflicted merge/rebase of the
//                                                               entry by regeneration (union of sections)
//
// --mode plain (stateless helpers): the section becomes an ordinary CommonJS module (copied
// require statements + verbatim body + module.exports) imported by a destructuring require at
// the original position; no link runtime. Refused unless the range holds only functions /
// static declarations and depends on the entry only through require-declared names.
// --mode closure (browser IIFE / UMD factory files under public/, default for public/**/*.js): link
// mode inside the file's module closure; sections are classic scripts registered with the browser
// link runtime (public/js/a4-module-link.js); every host page / service-worker list that loads the
// entry gets generated lines for the runtime + sections (tools/lib/a4-browser.js).
// --mode script (HTML inline <script>, default for *.html; flat classic .js files): a run of
// function declarations moves into its own classic script loaded just before (tools/lib/a4-script.js).
// --mode class / --mode object (member sections, CommonJS entries): the range is a run of MEMBERS
// inside one top-level construct -- methods of a class declaration, or entries of an object/array
// literal initializing a top-level declaration; the section is a link section whose body is those
// members and the entry keeps one generated line in their place (tools/lib/a4-members.js).
// --mode css (stylesheets under public/, default for *.css): ordered part files cut at top-level rule
// boundaries (contiguous prefix of the file, never inside a block); every page that <link>s the
// stylesheet and the service-worker precache list get generated lines for the parts right before
// the original reference, so the cascade order is unchanged (tools/lib/a4-css.js).
// Line numbers are V lines (lines of the virtual text). Until someone edits the file they are
// the original pre-split line numbers, so parallel lanes can pick disjoint ranges from the plan.
// Exit codes: 0 ok, 1 refused / check failed, 2 usage error.

const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const V = require('./lib/a4-virtual');
const { analyze, generate, verifyRoundTrip, report, SplitError } = require('./lib/a4-split');
const B = require('./lib/a4-browser');
const S = require('./lib/a4-script');
const C = require('./lib/a4-css');

function die(msg, code = 2) {
  process.stderr.write(`[split-section] ${msg}\n`);
  process.exit(code);
}

function opt(args, name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
}

function findPackageRoot(file) {
  let dir = path.dirname(file);
  for (;;) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

// The shared linker of the tree the ENTRY lives in: the nearest ancestor of the entry that holds
// packages/shared/module-link.js. Resolving it from this file's own location instead made the result
// depend on where the codemod runs from: the export tooling runs a copy materialised in a scratch directory, so
// every entry that falls back to the shared linker (packages/shared/*, tools/*) expected a require into
// that scratch directory and read stale, while the in-tree check-all read the same tree as current.
function sharedLinkerOf(entryAbs) {
  let dir = path.dirname(entryAbs);
  for (;;) {
    const candidate = path.join(dir, 'packages', 'shared', 'module-link.js');
    if (fs.existsSync(candidate)) return candidate;
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

function moduleLinkFor(entryAbs, explicit) {
  if (explicit) return path.resolve(explicit);
  const pkg = findPackageRoot(entryAbs);
  const candidates = [pkg && path.join(pkg, 'lib', 'module-link.js'), sharedLinkerOf(entryAbs), path.join(__dirname, '..', 'packages', 'shared', 'module-link.js')];
  const hit = candidates.find(c => c && fs.existsSync(c));
  if (!hit) die(`cannot find lib/module-link.js for ${entryAbs}; pass --module-link <path>`);
  return hit;
}

function loadState(entryAbs) {
  const entryText = fs.readFileSync(entryAbs, 'utf8');
  const composed = V.composeVirtual({ entryText, entryAbs, readSection: (f) => fs.readFileSync(f, 'utf8') });
  return { entryText, vText: composed.text, sections: composed.sections };
}

// The entry's split kind: 'cjs' (link/plain sections), 'closure' or 'script'.
function kindOf(sections) {
  const modes = new Set(sections.map(s => s.mode || 'link'));
  for (const k of ['closure', 'script', 'css']) {
    if (modes.has(k)) {
      if (modes.size > 1) throw new SplitError([`an entry cannot mix ${k} sections with ${[...modes].filter(m => m !== k).join('/')} sections`]);
      return k;
    }
  }
  return 'cjs';
}

function runtimeFor(entryAbs) {
  const pub = B.publicRoot(entryAbs);
  const rt = pub && path.join(pub, ...B.RUNTIME_PUBLIC.split('/'));
  if (!rt || !fs.existsSync(rt)) die(`closure mode needs ${B.RUNTIME_PUBLIC} under the entry's public/ dir`);
  return rt;
}

function roundTrip(files, entryAbs, vText) {
  const composed = V.composeVirtual({
    entryText: files.get(entryAbs),
    entryAbs,
    readSection: (f) => {
      if (!files.has(f)) throw new Error(`round-trip: ${entryAbs} references ${f} which was not generated`);
      return files.get(f);
    },
  });
  if (composed.text === vText) return null;
  const x = composed.text.split('\n'); const y = vText.split('\n');
  let i = 0;
  while (i < x.length && i < y.length && x[i] === y[i]) i += 1;
  return `round-trip mismatch at V line ${i + 1}:\n    expected: ${JSON.stringify(y[i])}\n    composed: ${JSON.stringify(x[i])}`;
}

function build(entryAbs, sections, vText, moduleLinkAbs, { containerLine } = {}) {
  const kind = kindOf(sections);
  let a; let files; let rep;
  if (kind === 'css') {
    try {
      a = C.analyzeCss({ vText, entryAbs, sections });
      files = C.generateCss(a);
    } catch (error) {
      if (error instanceof C.CssSplitError) throw new SplitError(error.problems);
      throw error;
    }
    rep = () => C.reportCss(a, files);
  } else if (kind === 'script') {
    try {
      a = S.analyzeScript({ vText, entryAbs, sections, requirers: /\.js$/.test(entryAbs) ? requirersOf(entryAbs) : [] });
      files = S.generateScript(a);
    } catch (error) {
      if (error instanceof S.ScriptSplitError) throw new SplitError(error.problems);
      throw error;
    }
    rep = () => S.reportScript(a, files);
  } else if (kind === 'closure') {
    let closure;
    try { closure = B.closureContainer(vText, { containerLine }); } catch (error) {
      if (error instanceof B.BrowserSplitError) throw new SplitError([error.message]);
      throw error;
    }
    closure.entryKey = B.publicKey(entryAbs);
    a = analyze({ vText, entryAbs, sections: sections.map(s => ({ ...s, mode: 'link' })), moduleLinkAbs: runtimeFor(entryAbs), closure });
    files = generate(a);
    rep = () => report(a, files);
  } else {
    a = analyze({ vText, entryAbs, sections, moduleLinkAbs });
    files = generate(a);
    rep = () => report(a, files);
  }
  if (files.has(entryAbs) && fs.existsSync(entryAbs)) files.set(entryAbs, V.collapseStyleMarkers(files.get(entryAbs), fs.readFileSync(entryAbs, 'utf8'), entryAbs));
  const mismatch = kind === 'cjs' ? verifyRoundTrip(files, entryAbs, vText) : roundTrip(files, entryAbs, vText);
  if (mismatch) throw new SplitError([mismatch]);
  if (kind !== 'cjs') addHosts(entryAbs, kind, sections.map(s => s.file), files);
  return { a, files, report: rep, kind };
}

// Files of the entry's package that require() it (script mode moves code out of its module scope).
function requirersOf(entryAbs) {
  const pkg = findPackageRoot(B.publicRoot(entryAbs) || entryAbs);
  if (!pkg) return [];
  const stem = path.basename(entryAbs, '.js').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let out = '';
  try {
    out = cp.execFileSync('git', ['grep', '--untracked', '-l', '-E', `require\\([^)]*${stem}(\\.js)?['"]`, '--', '*.js'], { cwd: pkg, encoding: 'utf8', maxBuffer: 1 << 26 });
  } catch (error) {
    if (error.status === 1 || error.status === 128) return []; // no match / not a git checkout
    throw error;
  }
  const entryNoExt = entryAbs.replace(/\.js$/, '');
  return out.split('\n').filter(Boolean).filter((rel) => {
    const abs = path.join(pkg, rel);
    const text = fs.readFileSync(abs, 'utf8');
    return [...text.matchAll(/require\(([^)]*)\)/g)].some((m) => {
      // A plain relative string literal names exactly one module: resolve it against the requiring
      // file and compare paths, so a different module that merely shares the entry's basename (for
      // example a test's own part named 01-<stem>.js) is not counted. Any other argument shape keeps
      // the conservative basename check.
      const literal = m[1].trim().match(/^(['"])(\.{1,2}\/[^'"]*)\1$/);
      if (literal) return path.resolve(path.dirname(abs), literal[2]).replace(/\.js$/, '') === entryNoExt;
      return m[1].includes(path.basename(entryAbs, '.js'));
    });
  });
}

// Generated asset lines in host pages / precache lists (and, for an HTML entry, the lines other
// split entries keep in it).
function addHosts(entryAbs, kind, sectionFiles, files) {
  let hosts;
  try { hosts = B.hostUpdates(entryAbs, kind, /\.html?$/.test(entryAbs) ? [] : sectionFiles, files); } catch (error) {
    if (error instanceof B.BrowserSplitError) throw new SplitError([error.message]);
    throw error;
  }
  for (const [f, t] of hosts) files.set(f, t);
}

function writeFiles(files) {
  const changed = [];
  for (const [file, text] of files) {
    let prev = null;
    try { prev = fs.readFileSync(file, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (prev === text) continue;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    changed.push(file);
  }
  return changed;
}

function gitRoot(cwd) {
  return cp.execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

// Tests whose text mentions a rewritten function AND reads the entry/section physically (not via
// the virtual helper) are the ones whose extracted function text changes.
function affectedTests(entryAbs, fnNames, sectionFiles) {
  const pkg = findPackageRoot(entryAbs);
  if (!pkg || !fnNames.length) return [];
  let root;
  try { root = gitRoot(pkg); } catch (error) { void error; return []; /* expected: not a git checkout (fixtures) */ }
  const dirs = ['tests', 'tests-integration', 'tests-e2e', 'tests-slow'].filter(d => fs.existsSync(path.join(pkg, d)));
  if (!dirs.length) return [];
  const names = fnNames.filter(n => /^[A-Za-z_$][\w$]*$/.test(n));
  if (!names.length) return [];
  let out = '';
  try {
    out = cp.execFileSync('git', ['grep', '-l', '-w', ...names.flatMap(n => ['-e', n]), '--', ...dirs], { cwd: pkg, encoding: 'utf8', maxBuffer: 1 << 26 });
  } catch (error) {
    if (error.status === 1) return []; // no match
    throw error;
  }
  const bases = [path.basename(entryAbs), ...sectionFiles.map(f => path.basename(f))];
  return out.split('\n').filter(Boolean).filter((rel) => {
    const text = fs.readFileSync(path.join(pkg, rel), 'utf8');
    return bases.some(b => new RegExp(`readFileSync\\([^;]*${b.replace(/[.]/g, '\\.')}`).test(text));
  }).map(rel => path.relative(root, path.join(pkg, rel)));
}

// css mode with --max: plan the parts automatically (planParts) and build them in one go.
function cmdCssAuto(args, write, entryAbs) {
  const max = Number(opt(args, '--max'));
  if (!Number.isInteger(max) || max < 100) die('--max must be an integer >= 100');
  const { vText, sections } = loadState(entryAbs);
  if (sections.length) die(`${entryAbs} is already split; use --from/--to to add a part, or unsplit first`, 1);
  const stem = path.basename(entryAbs, '.css');
  const dir = path.resolve(opt(args, '--dir') || path.join(path.dirname(entryAbs), stem));
  let parts;
  try { parts = C.planParts(vText, max); } catch (error) {
    if (error instanceof C.CssSplitError) die(error.message, 1);
    throw error;
  }
  const next = parts.map((p, i) => ({
    id: `${path.relative(path.dirname(entryAbs), path.join(dir, `part-${i + 1}`)).split(path.sep).join('/')}`,
    file: path.join(dir, `part-${i + 1}.css`), from: p.from, to: p.to, mode: 'css',
  }));
  let result;
  try { result = build(entryAbs, next, vText, null); } catch (error) {
    if (error instanceof SplitError) die(error.message, 1);
    throw error;
  }
  process.stdout.write(`${result.report()}\n`);
  const hostFiles = [...result.files.keys()].filter(f => f !== entryAbs && !next.some(x => x.file === f));
  if (hostFiles.length) process.stdout.write(`host files (generated asset lines): ${hostFiles.map(f => path.relative(process.cwd(), f)).join(', ')}\n`);
  process.stdout.write(`round-trip: OK (virtual text of the ${result.files.size} generated files == V)\n`);
  if (write) {
    const changed = writeFiles(result.files);
    process.stdout.write(`wrote ${changed.length} file(s):\n${changed.map(f => `  ${path.relative(process.cwd(), f)}`).join('\n')}\n`);
  }
}

function cmdAnalyzeOrApply(args, write) {
  const entryAbs = path.resolve(args[1] || die('missing <entry>'));
  if (/\.css$/.test(entryAbs) && opt(args, '--max') && opt(args, '--from') === null) return cmdCssAuto(args, write, entryAbs);
  const from = Number(opt(args, '--from'));
  const to = Number(opt(args, '--to'));
  if (!Number.isInteger(from) || !Number.isInteger(to)) die('--from and --to (V line numbers) are required');
  const outArg = opt(args, '--out');
  if (write && !outArg) die('apply needs --out <section file>');
  const browser = !!B.publicRoot(entryAbs);
  const defaultMode = /\.html?$/.test(entryAbs) ? 'script' : /\.css$/.test(entryAbs) ? 'css' : browser ? 'closure' : 'link';
  const mode = opt(args, '--mode') || defaultMode;
  if (!['link', 'plain', 'closure', 'script', 'class', 'object', 'css'].includes(mode)) die('--mode must be link, plain, closure, script, class, object or css');
  if (browser && (mode === 'class' || mode === 'object')) die(`--mode ${mode} is for CommonJS entries (not under public/)`);
  const stem = path.join(path.dirname(entryAbs), browser ? path.basename(entryAbs).replace(/\.[a-z]+$/, '') : 'server');
  const out = path.resolve(outArg || path.join(stem, `a4-candidate-${from}.${mode === 'css' ? 'css' : 'js'}`));
  const id = opt(args, '--id') || path.relative(path.dirname(entryAbs), out).replace(/\.(?:js|css)$/, '').split(path.sep).join('/');
  const { vText, sections } = loadState(entryAbs);
  if (sections.some(s => s.file === out)) die(`${out} is already a section of ${entryAbs}`);
  const next = [...sections, { id, file: out, from, to, mode }];
  const moduleLinkAbs = ['link', 'plain', 'class', 'object'].includes(mode) ? moduleLinkFor(entryAbs, opt(args, '--module-link')) : null;
  const containerLine = opt(args, '--container-line') ? Number(opt(args, '--container-line')) : undefined;
  let result;
  try {
    result = build(entryAbs, next, vText, moduleLinkAbs, { containerLine });
  } catch (error) {
    if (error instanceof SplitError) die(error.message, 1);
    throw error;
  }
  const { a, files } = result;
  process.stdout.write(`${result.report()}\n`);
  const hostFiles = [...files.keys()].filter(f => f !== entryAbs && !next.some(s => s.file === f));
  if (hostFiles.length) process.stdout.write(`host files (generated asset lines): ${hostFiles.map(f => path.relative(process.cwd(), f)).join(', ')}\n`);
  const tests = a.rewrittenFns ? affectedTests(entryAbs, [...a.rewrittenFns.keys()], next.map(s => s.file)) : [];
  if (tests.length) {
    process.stdout.write(`tests that mention a rewritten function and read the file physically (convert them to the virtual helper):\n${tests.map(t => `  ${t}`).join('\n')}\n`);
  }
  process.stdout.write(`round-trip: OK (virtual text of the ${files.size} generated files == V)\n`);
  if (write) {
    const changed = writeFiles(files);
    process.stdout.write(`wrote ${changed.length} file(s):\n${changed.map(f => `  ${path.relative(process.cwd(), f)}`).join('\n')}\n`);
  }
}

function cmdRebuild(args) {
  const entryAbs = path.resolve(args[1] || die('missing <entry>'));
  const check = args.includes('--check');
  const { vText, sections } = loadState(entryAbs);
  if (!sections.length) { process.stdout.write(`${entryAbs}: not split, nothing to rebuild\n`); return 0; }
  let result;
  try {
    result = build(entryAbs, sections, vText, linkRuntimeFor(entryAbs, sections, args));
  } catch (error) {
    if (error instanceof SplitError) die(error.message, 1);
    throw error;
  }
  if (check) {
    const stale = [];
    for (const [file, text] of result.files) {
      let cur = null;
      try { cur = fs.readFileSync(file, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (cur !== text) stale.push(path.relative(process.cwd(), file));
    }
    if (stale.length) {
      process.stderr.write(`[split-section] generated A4 link code is stale in:\n  ${stale.join('\n  ')}\n  run: node tools/split-section.js rebuild ${path.relative(process.cwd(), entryAbs)}\n`);
      return 1;
    }
    process.stdout.write(`[split-section] ${path.relative(process.cwd(), entryAbs)}: ${sections.length} section(s) up to date\n`);
    return 0;
  }
  const changed = writeFiles(result.files);
  process.stdout.write(`rebuild: ${sections.length} section(s), ${changed.length} file(s) rewritten\n${result.report()}\n`);
  return 0;
}

// cjs entries need lib/module-link.js; browser entries find their runtime themselves
function linkRuntimeFor(entryAbs, sections, args) {
  return kindOf(sections) === 'cjs' ? moduleLinkFor(entryAbs, opt(args, '--module-link')) : null;
}

function cmdUnsplit(args) {
  const entryAbs = path.resolve(args[1] || die('missing <entry>'));
  const id = opt(args, '--id') || die('--id required');
  const { vText, sections } = loadState(entryAbs);
  const victim = sections.find(s => s.id === id) || die(`no section ${id}`);
  const rest = sections.filter(s => s.id !== id);
  if (!rest.length) {
    const kind = kindOf(sections);
    const files = new Map([[entryAbs, vText]]);
    if (kind !== 'cjs') addHosts(entryAbs, kind, [], files);
    writeFiles(files);
  } else {
    const { files } = build(entryAbs, rest, vText, linkRuntimeFor(entryAbs, rest, args));
    writeFiles(files);
  }
  fs.rmSync(victim.file);
  process.stdout.write(`unsplit ${id}: folded ${path.relative(process.cwd(), victim.file)} back into ${path.relative(process.cwd(), entryAbs)}\n`);
}

function cmdVirtual(args) {
  const entryAbs = path.resolve(args[1] || die('missing <entry>'));
  const text = loadState(entryAbs).vText;
  const out = opt(args, '--out');
  if (out) fs.writeFileSync(out, text); else process.stdout.write(text);
}

// Top-level statements a range may contain, by V line: the module scope of a CommonJS entry, the
// closure body of a browser IIFE, or every inline classic script of an HTML page.
function cmdOutline(args) {
  const entryAbs = path.resolve(args[1] || die('missing <entry>'));
  const chunk = Number(opt(args, '--chunk') || 1250);
  const { vText } = loadState(entryAbs);
  const { parse } = require('./lib/a4-scope');
  const offs = V.lineOffsets(vText);
  const lineOf = (o) => { let lo = 0; let hi = offs.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (offs[m] <= o) lo = m; else hi = m - 1; } return lo + 1; };
  const groups = [];
  if (/\.html?$/.test(entryAbs)) {
    for (const sc of S.classicScripts(vText, entryAbs)) {
      if (sc.module || !sc.js || sc.end - sc.start < 2) continue;
      let ast;
      try { ast = parse(vText.slice(sc.start, sc.end)); } catch (error) { process.stdout.write(`script at V ${lineOf(sc.start)}: does not parse (${error.message})\n`); continue; }
      groups.push({ label: `inline <script> at V line ${lineOf(sc.tagStart)}`, ast, stmts: ast.body.map(st => ({ st, start: sc.start + st.start, end: sc.start + st.end })) });
    }
  } else {
    let pseudo = vText;
    let label = 'module scope';
    if (B.publicRoot(entryAbs)) {
      try {
        const c = B.closureContainer(vText);
        pseudo = c.pseudoText;
        label = `closure body (V ${c.headEndLine}-${lineOf(c.bodyEnd)})`;
      } catch (error) { if (!(error instanceof B.BrowserSplitError)) throw error; label = `classic script (${error.message.split(' -- ')[0]})`; }
    }
    const ast = parse(pseudo);
    groups.push({ label, ast, stmts: ast.body.map(st => ({ st, start: st.start, end: st.end })) });
  }
  const name = (st) => (st.id && st.id.name) || (st.declarations && st.declarations.map(d => d.id.name || d.id.type).join(',')) || '';
  if (args.includes('--members')) {
    // member sections (--mode class|object): the members of each top-level class / literal
    const memberMin = Number(opt(args, '--min-lines') || 200);
    for (const g of groups) {
      for (const { st } of g.stmts) {
        const holders = st.type === 'ClassDeclaration' ? [[st.id.name, 'class', st.body.body]]
          : st.type === 'VariableDeclaration' ? st.declarations.filter(d => d.init && /^(Object|Array)Expression$/.test(d.init.type))
            .map(d => [d.id.name, d.init.type === 'ObjectExpression' ? 'object' : 'array', d.init.properties || d.init.elements]) : [];
        for (const [nm, kind, items] of holders) {
          if (lineOf(st.end) - lineOf(st.start) + 1 < memberMin) continue;
          process.stdout.write(`== ${kind} ${nm} (V ${lineOf(st.start)}-${lineOf(st.end)}): ${items.length} members (--mode ${kind === 'class' ? 'class' : 'object'})\n`);
          let prevEnd = null; let chunkStart = null;
          for (const m of items.filter(Boolean)) {
            const a = lineOf(m.start); const b = lineOf(m.end);
            const from = prevEnd === null ? a : prevEnd + 1;
            if (chunkStart === null) chunkStart = from;
            if (b - chunkStart + 1 > chunk) { process.stdout.write(`-- cut before V ${from} (chunk V ${chunkStart}-${from - 1})\n`); chunkStart = from; }
            const key = m.key ? (m.key.name || m.key.value || '[computed]') : '';
            process.stdout.write(`V ${from}-${b}\t${b - from + 1}\t${m.type}${m.kind && m.kind !== 'init' && m.kind !== 'method' ? `:${m.kind}` : ''}${m.static ? ' static' : ''}${key ? ` ${key}` : ''}\n`);
            prevEnd = b;
          }
        }
      }
    }
    return;
  }
  if (args.includes('--runs')) {
    // script mode: maximal runs of movable statements (function declarations / static decls)
    const { buildScopes } = require('./lib/a4-scope');
    const { isStaticStatement } = require('./lib/a4-split');
    const minRun = Number(opt(args, '--min-lines') || 50);
    for (const g of groups) {
      const { programScope } = buildScopes(g.ast);
      process.stdout.write(`== ${g.label}: movable runs >= ${minRun} lines\n`);
      let run = null; let prevEnd = null;
      const flush = () => { if (run && run.to - run.from + 1 >= minRun) process.stdout.write(`V ${run.from}-${run.to}\t${run.to - run.from + 1}\t${run.n} decls (${run.first} .. ${run.last})\n`); run = null; };
      for (const { st, start, end } of g.stmts) {
        const a = lineOf(start); const b = lineOf(end);
        const movable = isStaticStatement(st, programScope) && !/__CTM_[A-Z0-9_]+__/.test(vText.slice(start, end)) && !(st.type === 'ExpressionStatement');
        if (!movable) { flush(); prevEnd = b; continue; }
        const from = prevEnd === null ? a : prevEnd + 1;
        if (!run) run = { from, to: b, n: 0, first: name(st) };
        run.to = b; run.n += 1; run.last = name(st);
        prevEnd = b;
      }
      flush();
    }
    return;
  }
  for (const g of groups) {
    process.stdout.write(`== ${g.label}: ${g.stmts.length} statements\n`);
    let prevEnd = null; let chunkStart = null;
    for (const { st, start, end } of g.stmts) {
      const a = lineOf(start); const b = lineOf(end);
      const from = prevEnd === null ? a : prevEnd + 1; // leading comments move with the statement
      if (chunkStart === null) chunkStart = from;
      if (b - chunkStart + 1 > chunk) { process.stdout.write(`-- cut before V ${from} (chunk V ${chunkStart}-${from - 1})\n`); chunkStart = from; }
      if (b - a + 1 >= Number(opt(args, '--min-lines') || 0)) process.stdout.write(`V ${from}-${b}\t${b - from + 1}\t${st.type}${name(st) ? ` ${name(st)}` : ''}\n`);
      prevEnd = b;
    }
  }
}

function cmdWhere(args) {
  // `where <entry> <V line>...` or `where <entry>:<V line>...` (the form lint output cites)
  const colon = /^(.+):(\d+)$/.exec(args[1] || '');
  const entryAbs = path.resolve(colon ? colon[1] : (args[1] || die('missing <entry>')));
  const vLines = [...(colon ? [colon[2]] : []), ...args.slice(2).filter(a => /^\d+$/.test(a))].map(Number);
  if (!vLines.length) die('usage: where <entry>:<V line> | where <entry> <V line> [...]');
  const lineMap = [];
  V.composeVirtual({ entryText: fs.readFileSync(entryAbs, 'utf8'), entryAbs, readSection: (f) => fs.readFileSync(f, 'utf8'), lineMap });
  for (const n of vLines) {
    const hit = lineMap[n - 1];
    process.stdout.write(hit ? `V ${n} -> ${path.relative(process.cwd(), hit[0])}:${hit[1]}\n` : `V ${n} -> (beyond the virtual text, ${lineMap.length} lines)\n`);
  }
}

function cmdVerify(args) {
  const entryAbs = path.resolve(args[1] || die('missing <entry>'));
  const ref = opt(args, '--against') || die('--against <git-ref> required');
  const root = gitRoot(path.dirname(entryAbs));
  const rel = path.relative(root, entryAbs).split(path.sep).join('/');
  const original = cp.execFileSync('git', ['show', `${ref}:${rel}`], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 });
  const { vText } = loadState(entryAbs);
  if (vText === original) { process.stdout.write(`verify: virtual ${rel} == ${ref}:${rel} (${original.split('\n').length} lines)\n`); return 0; }
  const a = vText.split('\n'); const b = original.split('\n');
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
  process.stderr.write(`verify: virtual ${rel} differs from ${ref} at line ${i + 1}\n  ${ref}: ${JSON.stringify(b[i])}\n  virtual: ${JSON.stringify(a[i])}\n`);
  return 1;
}

// Resolve a conflicted merge of an entry by regeneration (docs/contributing/split-files.md). During
// `git merge`/`rebase`, stage 2 (ours) and stage 3 (theirs) of the entry each compose with that
// side's section files into a virtual text. Splits never change the virtual text, so both must
// be equal (otherwise someone edited code on a lane: resolve that by hand first). The result
// is the union of both sides' sections, regenerated from scratch.
function cmdMergeResolve(args) {
  const entryAbs = path.resolve(args[1] || die('missing <entry>'));
  const root = gitRoot(path.dirname(entryAbs));
  const rel = path.relative(root, entryAbs).split(path.sep).join('/');
  const show = (spec) => {
    try {
      return cp.execFileSync('git', ['show', spec], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch (error) { void error; return null; /* expected: path absent on that side */ }
  };
  const side = (stage, ref) => {
    const entryText = show(`:${stage}:${rel}`);
    if (entryText === null) die(`no stage ${stage} for ${rel} -- is the merge still conflicted?`);
    const composed = V.composeVirtual({
      entryText,
      entryAbs,
      readSection: (f) => {
        const r = path.relative(root, f).split(path.sep).join('/');
        const t = show(`${ref}:${r}`) ?? (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null);
        if (t === null) die(`section ${r} missing on ${ref}`);
        return t;
      },
    });
    return composed;
  };
  const theirsRef = opt(args, '--theirs') || (fs.existsSync(path.join(root, '.git', 'MERGE_HEAD')) ? 'MERGE_HEAD' : 'REBASE_HEAD');
  const ours = side(2, 'HEAD');
  const theirs = side(3, theirsRef);
  if (ours.text !== theirs.text) {
    die(`virtual texts differ between HEAD and ${theirsRef}: code was edited (not only split) on a lane; merge that change by hand in the virtual text first`, 1);
  }
  const byId = new Map();
  for (const s of [...ours.sections, ...theirs.sections]) {
    const prev = byId.get(s.id);
    if (prev && (prev.from !== s.from || prev.to !== s.to || prev.file !== s.file)) die(`section ${s.id} differs between the two sides`, 1);
    byId.set(s.id, s);
  }
  const sections = [...byId.values()];
  let result;
  try {
    result = build(entryAbs, sections, ours.text, linkRuntimeFor(entryAbs, sections, args));
  } catch (error) {
    if (error instanceof SplitError) die(error.message, 1);
    throw error;
  }
  // section files: write every side's section from its ref (regenerated text wins)
  const changed = writeFiles(result.files);
  cp.execFileSync('git', ['add', '--', ...[...result.files.keys()].map(f => path.relative(root, f))], { cwd: root });
  process.stdout.write(`merge-resolve: ${sections.length} section(s) (${ours.sections.length} ours, ${theirs.sections.length} theirs), ${changed.length} file(s) regenerated and staged\n`);
  return 0;
}

function cmdCheckAll(args) {
  const root = path.resolve(opt(args, '--root') || '.');
  const files = cp.execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z', '--', '*.js', '*.html', '*.css'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 }).split('\0').filter(Boolean);
  const entries = [];
  for (const rel of files) {
    const abs = path.join(root, rel);
    let text;
    try { text = fs.readFileSync(abs, 'utf8'); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (text.includes(`\n${V.LINK_BEGIN}`) || text.startsWith(V.LINK_BEGIN) || /\/\/ @a4-plain-begin \S+\n/.test(text)
      || /^\/\/ @a4-moved \S+ -> \S+$/m.test(text) || /^\/\* @a4-moved \S+ -> \S+ \*\/$/m.test(text)) entries.push(abs);
  }
  let failed = 0;
  for (const e of entries) failed += cmdRebuild(['rebuild', e, '--check']);
  process.stdout.write(`[split-section] check-all: ${entries.length} split entr${entries.length === 1 ? 'y' : 'ies'}, ${failed} stale\n`);
  if (failed) process.stderr.write('[split-section] A split entry or section was edited without regenerating. For each stale entry listed above run `node tools/split-section.js rebuild <entry>` (the entry is the large file the sections hang off), then re-run `node tools/split-section.js check-all`. Do not edit the generated parts by hand.\n');
  return failed ? 1 : 0;
}

function main(argv) {
  const args = argv.slice(2);
  const cmd = args[0];
  switch (cmd) {
    case 'analyze': return cmdAnalyzeOrApply(args, false);
    case 'apply': return cmdAnalyzeOrApply(args, true);
    case 'rebuild': process.exitCode = cmdRebuild(args); return undefined;
    case 'unsplit': return cmdUnsplit(args);
    case 'virtual': return cmdVirtual(args);
    case 'where': return cmdWhere(args);
    case 'outline': return cmdOutline(args);
    case 'verify': process.exitCode = cmdVerify(args); return undefined;
    case 'check-all': process.exitCode = cmdCheckAll(args); return undefined;
    case 'merge-resolve': process.exitCode = cmdMergeResolve(args); return undefined;
    default:
      process.stdout.write(`${fs.readFileSync(__filename, 'utf8').split('\n').slice(3).filter((l, i, all) => all.slice(0, i + 1).every(x => x.startsWith('//'))).map(l => l.replace(/^\/\/ ?/, '')).join('\n')}\n`);
      return cmd ? die(`unknown command ${cmd}`) : undefined;
  }
}

// Members (with their V line spans) of every top-level class / literal-initialized declaration.
function memberSpans(text) {
  const { parse } = require('./lib/a4-scope');
  const offs = V.lineOffsets(text);
  const lineOf = (o) => { let lo = 0; let hi = offs.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (offs[m] <= o) lo = m; else hi = m - 1; } return lo + 1; };
  const out = [];
  for (const st of parse(text).body) {
    const holders = st.type === 'ClassDeclaration' ? [{ name: `class ${st.id.name}`, open: st.body.start, items: st.body.body, end: st.end }]
      : st.type === 'VariableDeclaration' ? st.declarations.filter(d => d.init && /^(Object|Array)Expression$/.test(d.init.type) && d.id.type === 'Identifier')
        .map(d => ({ name: `literal ${d.id.name}`, open: d.init.start, items: (d.init.properties || d.init.elements).filter(Boolean), end: d.init.end })) : [];
    for (const h of holders) {
      out.push({ name: h.name, start: st.start, end: h.end, items: h.items.map((it, k) => ({ start: it.start, end: it.end, from: (k ? lineOf(h.items[k - 1].end) : lineOf(h.open)) + 1, to: lineOf(it.end) })) });
    }
  }
  return { out, lineStart: (n) => offs[n - 1], lineEnd: (n) => (n < offs.length ? offs[n] - 1 : text.length) };
}

// For generators that own a split file (tools/generate-feature-manifest.js, tools/flag-reaper.js):
// write a NEW virtual text for an entry. An unsplit entry is written as is. An entry split only
// into member sections keeps each section's member-index range (members k1..k2 of the same class /
// literal), recomputed as V lines of the new text; everything is then regenerated (round-trip
// proven). Other split kinds refuse (regenerating them needs a human to pick ranges).
function writeVirtual(entryPath, newText, { moduleLink } = {}) {
  const entryAbs = path.resolve(entryPath);
  const { vText, sections } = fs.existsSync(entryAbs) ? loadState(entryAbs) : { vText: '', sections: [] };
  if (!sections.length) { fs.writeFileSync(entryAbs, newText); return [entryAbs]; }
  const { isMemberMode } = require('./lib/a4-members');
  const bad = sections.filter(s => !isMemberMode(s.mode));
  if (bad.length) throw new SplitError([`writeVirtual: ${entryAbs} has non-member sections (${bad.map(s => s.id).join(', ')}); unsplit them first`]);
  const before = memberSpans(vText);
  const after = memberSpans(newText);
  const next = sections.map((s) => {
    const start = before.lineStart(s.from); const end = before.lineEnd(s.to);
    const c = before.out.find(h => h.start < start && h.end > end);
    const k1 = c ? c.items.findIndex(it => it.start >= start) : -1;
    const k2 = c ? c.items.reduce((acc, it, k) => (it.end <= end ? k : acc), -1) : -1;
    const n = c && after.out.find(h => h.name === c.name);
    if (k1 < 0 || k2 < k1 || !n || k1 >= n.items.length) throw new SplitError([`writeVirtual: section ${s.id} cannot be mapped onto the new text of ${entryAbs}; unsplit it first`]);
    return { ...s, from: n.items[k1].from, to: n.items[Math.min(k2, n.items.length - 1)].to };
  });
  const { files } = build(entryAbs, next, newText, moduleLinkFor(entryAbs, moduleLink));
  return writeFiles(files);
}

if (require.main === module) main(process.argv);

module.exports = { main, loadState, build, writeVirtual, requirersOf };
