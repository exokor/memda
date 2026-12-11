#!/usr/bin/env node
'use strict';

// `--retarget-tests`.
//
// After a split, a test that reads the entry file as TEXT keeps seeing the entry -- which is now a
// thin loader, so its assertions silently look at the wrong bytes. This pass rewrites the read
// expression itself:
//
//   fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8')
//     -> require('../../tests/helpers/source-slice')
//          .readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'server.js')))
//
// The replacement keeps the ORIGINAL read expression byte for byte, wrapped in
// `require('node:path').resolve(...)`: that is the portable absolute filename the helper needs, it
// preserves the `process.cwd()`-relative contract of a relative `readFileSync` argument, and it
// keeps every binding the expression used (`__dirname`, `__filename`, `S.__dirname`, a local const)
// intact -- so the rewritten file spells no project or repository layout of its own (enforced by
// tools/layout-literal-lint.js). The replacement is byte-identical in behaviour before the split (the
// helper returns plain file text when the entry has no manifest) and returns the concatenated
// logical source after it.
//
// The expression is located in the AST (acorn, resolved exactly like tools/split-file/analyze.js) and
// spliced by byte range, so comments/formatting outside the call are untouched. A `readFileSync(`
// whose first argument cannot be resolved statically AND whose text mentions the entry basename is
// reported as `retarget: skipped <file>:<line> <reason>` and left alone -- the manual tail
// measures. `--list` is a dry run: nothing is written.
//
//   node tools/split-file/retarget-tests.js (--entry <relPath> | --plan <plan.json>) [--list] [--root <dir>]

const fs = require('node:fs');
const path = require('node:path');

// acorn is not a dependency of either project; it is installed under packages/ctm (the same
// resolution tools/split-file/analyze.js and tools/move-only-check.js use).
let acorn = null;
try {
  acorn = require('../../node_modules/acorn');
} catch (_ctm) { /* expected: a checkout without packages/ctm dependencies installed; try the root copy */
  try { acorn = require('acorn'); } catch (_root) { acorn = null; /* expected: reported by the caller */ }
}

const PARSE_OPTIONS = {
  ecmaVersion: 'latest',
  sourceType: 'script',
  allowHashBang: true,
  locations: true,
  ranges: true,
};

// The three test roots (the CTM project, the Memda project, the repository root);
// `tests*` covers tests, tests-integration, tests-e2e, tests-slow. The project directories come from
// the tree's layout table (tools/lib-repo-layout.js): `packages/ctm/` and `packages/agent/` here,
// `packages/ctm/` and `packages/agent/` in the OSS export. A root that carries no layout of its own
// (a fixture tree) is spelled with this checkout's names, so this checkout's table fills the gap.
const { projectDirs } = require('../lib-repo-layout');
// Read-only use: the manifest index is the only thing that knows a test file is an EMITTED FRAGMENT of
// a split, which is what makes `S.__dirname` stand for the logical entry directory (see logicalAnchors).
const { loadManifestIndex } = require('../logical-source');
const TEST_PROJECTS = ['ctm', 'memda'];

// The split kinds whose emitted files are loaded by a shared `<name>.test.js` entry, so a fragment
// spells `__dirname`/`__filename` through the state object the loader fills in
// (`S.__dirname = __dirname; S.__filename = __filename;`). A `cjs`/`browser-iife` split has no such
// state object and is never in scope here.
const FRAGMENT_KINDS = new Set(['node-test', 'node-test-shared']);

function projectDirsFor(root) {
  const own = projectDirs(root);
  const checkout = projectDirs();
  const dirs = {};
  for (const id of TEST_PROJECTS) {
    const dir = own[id] || checkout[id];
    if (dir) dirs[id] = dir;
  }
  return dirs;
}
const SKIPPED_DIRS = new Set(['node_modules', 'fixtures', 'helpers', '.git']);

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function readPlanEntry(planPath, root) {
  const parsed = JSON.parse(fs.readFileSync(path.resolve(root, planPath), 'utf8'));
  if (!parsed || typeof parsed.entry !== 'string' || !parsed.entry) {
    throw new Error(`plan has no entry: ${planPath}`);
  }
  return parsed.entry;
}

function walkTree(root, dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_missing) { /* expected: a projects' tests dir that does not exist in this checkout */
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIPPED_DIRS.has(entry.name)) continue;
      walkTree(root, full, out);
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(path.relative(root, full).split(path.sep).join('/'));
    }
  }
  return out;
}

function testFiles(root) {
  const files = [];
  for (const project of [...Object.values(projectDirsFor(root)), '']) {
    const base = project ? path.join(root, project) : root;
    let entries;
    try {
      entries = fs.readdirSync(base, { withFileTypes: true });
    } catch (_missing) { /* expected: a checkout without this project */
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith('tests')) continue;
      walkTree(root, path.join(base, entry.name), files);
    }
  }
  return [...new Set(files)].sort();
}

function walkAst(node, visit) {
  if (!node || typeof node.type !== 'string') return;
  visit(node);
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'loc' || key === 'start' || key === 'end' || key === 'range') continue;
    const value = node[key];
    if (Array.isArray(value)) {
      for (const child of value) if (child && typeof child.type === 'string') walkAst(child, visit);
    } else if (value && typeof value.type === 'string') {
      walkAst(value, visit);
    }
  }
}

// The LOGICAL anchors of every emitted fragment of a node-test / node-test-shared split, keyed by the
// fragment's repo-relative path: `{ dir, file }`, both absolute under `root`.
//
// A fragment spells its lexical `__dirname`/`__filename` as `S.__dirname`/`S.__filename` -- the
// state object the loader writes from its own lexical scope (`S.__dirname = __dirname`). Those values
// therefore describe the LOGICAL entry, not the fragment's own directory, so a fragment's
// `fs.readFileSync(path.join(S.__dirname, '..', 'server.js'))` reads the same bytes the pre-split test
// read. Outside such a fragment the same spelling is an ordinary object property and stays unresolved.
function logicalAnchors(root) {
  const anchors = new Map();
  for (const manifest of loadManifestIndex(root).values()) {
    if (!manifest || !FRAGMENT_KINDS.has(manifest.kind) || !Array.isArray(manifest.files)) continue;
    if (typeof manifest.entry !== 'string' || !manifest.entry) continue;
    const logical = {
      dir: path.resolve(root, path.posix.dirname(manifest.entry)),
      file: path.resolve(root, manifest.entry),
    };
    for (const fileRel of manifest.files) {
      if (typeof fileRel !== 'string' || !fileRel) continue;
      anchors.set(fileRel, logical);
    }
  }
  return anchors;
}

function requireSpecifier(node) {
  if (!node || node.type !== 'CallExpression') return null;
  const { callee } = node;
  if (callee.type !== 'Identifier' || callee.name !== 'require') return null;
  const [first] = node.arguments;
  if (!first || first.type !== 'Literal' || typeof first.value !== 'string') return null;
  return first.value;
}

// A path expression is resolved to its SEGMENTS, never to a premature absolute path: the segments of
// `path.join(__dirname, '..', 'server.js')` are ['/repo/packages/ctm/tests', '..', 'server.js'],
// and only the assembled list can be resolved. Resolving a bare `'server.js'` against the test
// directory instead would silently point at the wrong file.
function pathSegments(node, ctx) {
  if (!node) return null;
  if (node.type === 'Literal') return typeof node.value === 'string' ? [node.value] : null;
  if (node.type === 'TemplateLiteral') {
    if (node.expressions.length !== 0 || node.quasis.length !== 1) return null;
    const cooked = node.quasis[0].value.cooked;
    return cooked === undefined ? null : [cooked];
  }
  if (node.type === 'Identifier') {
    if (node.name === '__dirname') return [ctx.dir];
    if (node.name === '__filename') return [ctx.file];
    return ctx.bindings.has(node.name) ? ctx.bindings.get(node.name) : null;
  }
  // The fragment seam: `S.__dirname` / `S.__filename` in an emitted fragment of a split test
  // stands for the LOGICAL entry's directory / file (ctx.anchor is null everywhere else, so the
  // spelling stays an unresolved object property -- the pre-split behaviour).
  if (node.type === 'MemberExpression' && !node.computed && node.object.type === 'Identifier' && node.object.name === 'S'
    && node.property.type === 'Identifier' && (node.property.name === '__dirname' || node.property.name === '__filename')) {
    if (!ctx.anchor) return null;
    return [node.property.name === '__dirname' ? ctx.anchor.dir : ctx.anchor.file];
  }
  if (node.type !== 'CallExpression') return null;
  const { callee } = node;
  if (callee.type !== 'MemberExpression' || callee.computed) return null;
  const method = callee.property.name;
  if (isPathModule(callee.object, ctx) && (method === 'join' || method === 'resolve')) {
    const segments = [];
    for (const argument of node.arguments) {
      if (argument.type === 'SpreadElement') return null;
      const value = pathSegments(argument, ctx);
      if (value === null) return null;
      segments.push(...value);
    }
    return method === 'join' && segments.length === 0 ? null : segments;
  }
  // `require.resolve('../server.js')` resolves against the requiring file, exactly like __dirname.
  if (isRequire(callee.object) && method === 'resolve') {
    const [first] = node.arguments;
    const segments = pathSegments(first, ctx);
    return segments === null || segments.length !== 1 ? null : [path.resolve(ctx.dir, segments[0])];
  }
  return null;
}

function isRequire(node) {
  return Boolean(node) && node.type === 'Identifier' && node.name === 'require';
}

// `path`, `nodePath`, ... the local names bound to the `path` module, plus the inline
// `require('node:path').join(...)` spelling.
function isPathModule(node, ctx) {
  if (!node) return false;
  if (node.type === 'Identifier') return ctx.pathModules.has(node.name);
  if (node.type !== 'CallExpression') return false;
  return isRequire(node.callee);
}

// A cwd-relative expression (`readFileSync('server.js')`) cannot be attributed to any file, so it is
// never rewritten: only an expression whose assembled path is already absolute resolves.
function absolutePath(segments) {
  if (segments === null || segments.length === 0) return null;
  return path.isAbsolute(segments[0]) ? path.resolve(...segments) : null;
}

// Pass 1: the local names bound to the `path` module (`const nodePath = require('path')`).
function pathModuleNames(ast) {
  const names = new Set();
  walkAst(ast, (node) => {
    if (node.type !== 'VariableDeclarator' || !node.init) return;
    if (node.id.type !== 'Identifier') return;
    const specifier = requireSpecifier(node.init);
    if (specifier === 'path' || specifier === 'node:path') names.add(node.id.name);
  });
  return names;
}

function staticPath(node, ctx) {
  return absolutePath(pathSegments(node, ctx));
}

// Pass 2: every `const NAME = <static path expression>` in the file, kept as segments. A name
// declared twice with different values, or whose initialiser is not static, is dropped rather than
// guessed at -- a wrong rewrite is worse than a skipped one.
function collectBindings(ast) {
  const bindings = new Map();
  const declarations = new Map();
  walkAst(ast, (node) => {
    if (node.type !== 'VariableDeclarator' || !node.init) return;
    if (node.id.type !== 'Identifier') return;
    const name = node.id.name;
    if (!declarations.has(name)) declarations.set(name, []);
    declarations.get(name).push(node.init);
  });
  for (const [name, inits] of declarations) {
    if (inits.length !== 1) { bindings.set(name, null); continue; }
    if (requireSpecifier(inits[0]) !== null) { bindings.set(name, null); continue; }
    bindings.set(name, inits[0]);
  }
  return bindings;
}

// Resolve the collected initialisers to segment lists, iterating so a name defined in terms of
// another (`const root = path.join(__dirname, '..')`) still resolves whatever the declaration order.
// A name that never resolves is dropped, so it cannot masquerade as a global of the same spelling.
function resolveBindings(raw, ctx) {
  const resolved = new Map();
  let pending = [...raw.entries()].filter(([, init]) => init);
  let progress = pending.length > 0;
  while (progress) {
    progress = false;
    const next = [];
    for (const [name, init] of pending) {
      const segments = pathSegments(init, { ...ctx, bindings: resolved });
      if (segments === null) { next.push([name, init]); continue; }
      resolved.set(name, segments);
      progress = true;
    }
    pending = next;
  }
  return resolved;
}

function calleeName(node) {
  if (!node || node.type !== 'CallExpression') return null;
  const { callee } = node;
  if (callee.type === 'Identifier') return callee.name === 'readFileSync' ? 'readFileSync' : null;
  if (callee.type === 'MemberExpression' && !callee.computed && callee.property.name === 'readFileSync') return 'readFileSync';
  return null;
}

// The source-slice helper of the project that owns the test file; a root-level test uses the helper
// of the entry's project, and the CTM helper when the entry is root-owned too.
function helperPathFor(fileRel, entryRel, dirs = projectDirsFor(process.cwd())) {
  const inside = (rel, dir) => rel.startsWith(`${dir}/`);
  const owner = [dirs['ctm'], dirs['memda']].find((dir) => dir && inside(fileRel, dir))
    || (dirs['memda'] && inside(entryRel, dirs['memda']) ? dirs['memda'] : dirs['ctm']);
  return `${owner}/tests/helpers/source-slice.js`;
}

function relativeSpecifier(fromFileRel, toRel) {
  const specifier = path.posix.relative(path.posix.dirname(fromFileRel), toRel).replace(/\.js$/, '');
  return specifier.startsWith('.') ? specifier : `./${specifier}`;
}

function lineOf(source, offset) {
  let line = 1;
  for (let index = 0; index < offset && index < source.length; index += 1) if (source[index] === '\n') line += 1;
  return line;
}

// Only erase an options expression when its read semantics and lack of side effects are proved.
// Default encoding returns bytes; this pass reconstructs UTF-8 program text through the helper.
function readTypeFor(node) {
  if (node.arguments.length === 1) return 'buffer';
  if (node.arguments.length !== 2) return null;
  let encoding = node.arguments[1];
  if (encoding.type === 'ObjectExpression') {
    const props = encoding.properties;
    if (props.length === 0) return 'buffer';
    if (props.length !== 1) return null;
    const prop = props[0];
    if (prop.type !== 'Property' || prop.computed || prop.method || prop.kind !== 'init'
        || (prop.key.name || prop.key.value) !== 'encoding') return null;
    encoding = prop.value;
  }
  if (encoding.type !== 'Literal') return null;
  if (encoding.value === null || encoding.value === '') return 'buffer';
  if (typeof encoding.value === 'string' && /^(utf8|utf-8)$/i.test(encoding.value)) return 'utf8';
  return null;
}

// { sites: [{start, end, line, text, readType}], skipped: [{line, text, reason}] }
function findSites(source, root, fileRel, entryRel, anchors = logicalAnchors(root)) {
  const ast = acorn.parse(source, PARSE_OPTIONS);
  const pathModules = pathModuleNames(ast);
  const base = {
    dir: path.resolve(root, path.posix.dirname(fileRel)),
    file: path.join(root, fileRel),
    pathModules,
    anchor: anchors.get(fileRel) || null,
  };
  const ctx = { ...base, bindings: resolveBindings(collectBindings(ast), { ...base, bindings: new Map() }) };
  const entryAbs = path.resolve(root, entryRel);
  const basename = path.posix.basename(entryRel);
  const sites = [];
  const skipped = [];
  walkAst(ast, (node) => {
    if (calleeName(node) !== 'readFileSync') return;
    const argument = node.arguments[0];
    if (!argument) return;
    const text = source.slice(argument.start, argument.end);
    const resolved = staticPath(argument, ctx);
    if (resolved !== null) {
      if (resolved === entryAbs) {
        const readType = readTypeFor(node);
        if (readType === null) skipped.push({ line: lineOf(source, node.start), text, reason: 'unproved readFileSync encoding/options' });
        else sites.push({ start: node.start, end: node.end, line: lineOf(source, node.start), text, readType });
      }
      return;
    }
    if (text.includes(basename)) {
      skipped.push({ line: lineOf(source, node.start), text, reason: 'unresolvable path expression' });
    }
  });
  return { sites, skipped };
}

function rewriteSource(source, fileRel, entryRel, sites, dirs = projectDirsFor(process.cwd())) {
  const helper = relativeSpecifier(fileRel, helperPathFor(fileRel, entryRel, dirs));
  let out = source;
  for (const site of [...sites].sort((a, b) => b.start - a.start)) {
    if (!['buffer', 'utf8'].includes(site.readType)) throw new Error('unproved readFileSync encoding/options');
    const logical = `require('${helper}').readLogicalSource(require('node:path').resolve(${site.text}))`;
    const replacement = site.readType === 'buffer' ? `require('node:buffer').Buffer.from(${logical}, 'utf8')` : logical;
    out = `${out.slice(0, site.start)}${replacement}${out.slice(site.end)}`;
  }
  return out;
}

function runRetargetTests(argv = [], options = {}) {
  if (!acorn) return { code: 2, lines: ['retarget-tests: acorn is not installed (packages/ctm/node_modules)'], sites: 0, skipped: [], files: 0 };
  const root = path.resolve(options.root || option(argv, '--root') || process.cwd());
  const listOnly = argv.includes('--list') || options.list === true;
  const planPath = option(argv, '--plan');
  const entryRel = planPath ? readPlanEntry(planPath, root) : option(argv, '--entry');
  if (!entryRel) {
    return { code: 2, lines: ['usage: node tools/split-file/retarget-tests.js (--entry <relPath> | --plan <plan.json>) [--list] [--root <dir>]'], sites: 0, skipped: [], files: 0 };
  }
  const lines = [];
  const skipped = [];
  const dirs = projectDirsFor(root);
  const anchors = logicalAnchors(root);
  let siteCount = 0;
  let fileCount = 0;
  for (const fileRel of testFiles(root)) {
    const source = fs.readFileSync(path.join(root, fileRel), 'utf8');
    if (!source.includes('readFileSync')) continue;
    let found;
    try {
      found = findSites(source, root, fileRel, entryRel, anchors);
    } catch (error) {
      // A test file that does not parse (ESM, JSX, syntax fixture) is reported, never guessed at.
      lines.push(`retarget: skipped ${fileRel}:1 unparseable (${error.message.split('\n')[0]})`);
      skipped.push({ file: fileRel, line: 1, reason: 'unparseable' });
      continue;
    }
    for (const entry of found.skipped) {
      lines.push(`retarget: skipped ${fileRel}:${entry.line} ${entry.reason} (${entry.text})`);
      skipped.push({ file: fileRel, line: entry.line, reason: entry.reason, text: entry.text });
    }
    if (found.sites.length === 0) continue;
    siteCount += found.sites.length;
    fileCount += 1;
    const rewritten = rewriteSource(source, fileRel, entryRel, found.sites, dirs);
    if (!listOnly) fs.writeFileSync(path.join(root, fileRel), rewritten);
    lines.push(`retarget: ${fileRel} ${listOnly ? 'would rewrite' : 'rewrote'} ${found.sites.length} site(s) -> ${relativeSpecifier(fileRel, helperPathFor(fileRel, entryRel, dirs))}`);
  }
  lines.push(`retarget-tests: ${siteCount} site(s) in ${fileCount} file(s); ${skipped.length} skipped${listOnly ? ' (dry run)' : ''}`);
  return { code: 0, lines, sites: siteCount, files: fileCount, skipped, listOnly };
}

function main(argv) {
  const result = runRetargetTests(argv, {});
  for (const line of result.lines) process.stdout.write(`${line}\n`);
  return result.code;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = {
  runRetargetTests,
  testFiles,
  findSites,
  rewriteSource,
  staticPath,
  relativeSpecifier,
  helperPathFor,
  projectDirsFor,
  logicalAnchors,
};
