'use strict';

// The census of every `requestAnimationFrame`
// call site in CTM's client code, classified by how the call is used:
//
//   BARE          the call is an `ExpressionStatement` — nothing is done with the handle, so the
//                 callback is fire-and-forget and cannot be cancelled or coalesced.
//   SLOT-ASSIGNED the call is assigned to a slot (`x = requestAnimationFrame(...)`, `const x =
//                 requestAnimationFrame(...)`), i.e. it COULD be coalesced/cancelled.
//   OTHER         anything else (returned, passed as an argument, part of a larger expression).
//
// This is the evidence base for the idle-wake freeze: the tab-bar refresh queues one frame
// per tab render at a BARE site, so a hidden page accumulates ~1,000+ callbacks and runs them all in
// one 2-31 s frame on wake.
//
// Callable form: `censusRequestAnimationFrameSites(repoRoot)` returns
// `{ total, summary, sites, errs }`; `file` paths are relative to `repoRoot`. Retains its CLI entry,
// which writes the JSON to `argv[3]` when one is given.
//
// `enumerateRafCensusFiles(repoRoot)` returns the
// census's read set (index.html first, then every JS file, sorted POSIX repo-relative paths) so a
// consumer can materialize exactly the files the census reads instead of copying the whole tree.
//
// Moved this module from
// `tests/helpers/raf-census.js` to `bin/lib/raf-census.js` so the rAF-site lint can import it;
// `tests/helpers/raf-census.js` re-exports it. The move also made the census ROOT-DRIVEN: the client
// tree it walks is resolved from the `repoRoot` it is handed (`<repoRoot>/packages/ctm/public`)
// instead of from `__dirname`, so the lint's meta-test can run it against a temp copy of the tree. The
// return shape is unchanged; for the monorepo root the sites are byte-identical.

const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');
// A4: split entries are censused through their virtual (pre-split) text; generated section files
// read as '' (their sites belong to the entry), so the census is invariant under splits.
const { readLintSource } = require('../../../../tools/lib/a4-virtual');

// This module lives in `<project>/bin/lib/`, so the monorepo root it censuses by default is three
// levels up.
const MONOREPO_ROOT = path.join(__dirname, '..', '..', '..', '..');
const PROJECT_DIR_NAME = 'packages/ctm';

const ACORN_OPTIONS = {
  ecmaVersion: 'latest',
  allowAwaitOutsideFunction: true,
  allowReturnOutsideFunction: true,
  locations: true,
};

const SKIP_KEYS = new Set(['type', 'start', 'end', 'loc']);

// Render an expression the way a human would read it back: `a`, `a.b`, `a[b]`, `this`,
// `f(...)`, `<?>` for anything else.
function sourceOf(node) {
  if (!node) return '';
  switch (node.type) {
    case 'Identifier':
      return node.name;
    case 'MemberExpression':
      return `${sourceOf(node.object)}.${node.computed ? `[${sourceOf(node.property)}]` : node.property.name}`;
    case 'ThisExpression':
      return 'this';
    case 'CallExpression':
      return `${sourceOf(node.callee)}(...)`;
    default:
      return '<?>';
  }
}

// Innermost-first list of enclosing function-like frames, e.g. "scheduleTabNavigationRefresh[FunctionDeclaration]".
function enclosingChain(node, parents) {
  const chain = [];
  let cursor = parents.get(node);
  while (cursor) {
    if (/Function/.test(cursor.type) || cursor.type === 'MethodDefinition') {
      let name = cursor.id && cursor.id.name;
      const parent = parents.get(cursor);
      if (!name && parent) {
        if (parent.type === 'VariableDeclarator') name = parent.id.name;
        else if (parent.type === 'Property' || parent.type === 'ObjectProperty') name = String(parent.key.name || parent.key.value);
        else if (parent.type === 'AssignmentExpression') name = sourceOf(parent.left);
        else if (parent.type === 'CallExpression') name = `cb(arg of ${sourceOf(parent.callee)})`;
      }
      chain.push(`${name || '(anon)'}[${cursor.type}]`);
    }
    cursor = parents.get(cursor);
  }
  return chain;
}

function buildParentMap(ast) {
  const parents = new Map();
  (function walk(node, parent) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const child of node) walk(child, parent);
      return;
    }
    if (typeof node.type !== 'string') return;
    parents.set(node, parent);
    for (const key of Object.keys(node)) {
      if (SKIP_KEYS.has(key)) continue;
      if (node[key] && typeof node[key] === 'object') walk(node[key], node);
    }
  })(ast, null);
  return parents;
}

function classify(call, parent) {
  let shape = 'OTHER';
  let slot = null;
  if (parent && parent.type === 'ExpressionStatement') {
    shape = 'BARE';
  } else if (parent && parent.type === 'AssignmentExpression' && parent.right === call) {
    shape = 'SLOT-ASSIGNED';
    slot = sourceOf(parent.left);
  } else if (parent && parent.type === 'VariableDeclarator' && parent.init === call) {
    shape = 'SLOT-ASSIGNED';
    slot = sourceOf(parent.id);
  }
  return { shape, slot };
}

function collectFromAst(ast, file, lineOffset, sites) {
  const parents = buildParentMap(ast);
  (function visit(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }
    if (typeof node.type !== 'string') return;
    if (node.type === 'CallExpression') {
      const callee = sourceOf(node.callee);
      if (/(^|\.)requestAnimationFrame$/.test(callee)) {
        const parent = parents.get(node) || null;
        const { shape, slot } = classify(node, parent);
        sites.push({
          file,
          line: node.loc.start.line + lineOffset,
          column: node.loc.start.column,
          callee,
          shape,
          slot,
          parent: parent && parent.type,
          enclosing: enclosingChain(node, parents),
        });
      }
    }
    for (const key of Object.keys(node)) {
      if (SKIP_KEYS.has(key)) continue;
      if (node[key] && typeof node[key] === 'object') visit(node[key]);
    }
  })(ast);
}

// Inline <script> bodies of public/index.html. `lineOffset` re-bases the AST's 1-based lines onto the
// HTML file so the reported line points at the real line of index.html.
function censusIndexHtmlInlineScripts(indexHtml, repoRoot, sites, errs) {
  const html = readLintSource(indexHtml);
  const file = relPath(repoRoot, indexHtml);
  const openTag = /<script\b([^>]*)>/gi;
  let match;
  while ((match = openTag.exec(html))) {
    if (/\bsrc\s*=/i.test(match[1] || '')) continue;
    const bodyStart = match.index + match[0].length;
    const bodyEnd = html.toLowerCase().indexOf('</script>', bodyStart);
    if (bodyEnd < 0) continue;
    const body = html.slice(bodyStart, bodyEnd);
    const lineOffset = html.slice(0, bodyStart).split('\n').length - 1;
    try {
      collectFromAst(acorn.parse(body, ACORN_OPTIONS), file, lineOffset, sites);
    } catch (error) {
      errs.push(`${file}: ${error.message}`);
    }
  }
}

// The ONE walk rule behind both the census and
// `enumerateRafCensusFiles` — readdir order, depth-first, recursing into every directory except
// `node_modules`, collecting `*.js` files. Keeping it in one place is what makes the lint's temp copy
// provably the same set the census reads (a second, hand-rolled walk would be free to drift).
function walkJsFiles(dir, files) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') walkJsFiles(full, files);
      continue;
    }
    if (entry.name.endsWith('.js')) files.push(full);
  }
  return files;
}

function censusJsDir(dir, repoRoot, sites, errs) {
  for (const full of walkJsFiles(dir, [])) {
    const file = relPath(repoRoot, full);
    let ast = null;
    for (const sourceType of ['script', 'module']) {
      try {
        ast = acorn.parse(readLintSource(full), { ...ACORN_OPTIONS, sourceType });
        break;
      } catch {
        // expected: try the other sourceType before declaring the file unparseable
      }
    }
    if (!ast) {
      errs.push(file);
      continue;
    }
    collectFromAst(ast, file, 0, sites);
  }
}

function relPath(repoRoot, full) {
  return path.relative(repoRoot, full);
}

// Repo-relative POSIX form of a path, so a file list is identical on every platform.
function relPosix(repoRoot, full) {
  return relPath(repoRoot, full).split(path.sep).join('/');
}

// The exact READ SET of `censusRequestAnimationFrameSites`, as sorted repo-relative POSIX paths —
// `packages/ctm/public/index.html` first, then every `*.js` under `packages/ctm/public/js`
// (same `walkJsFiles` rule, so the two can never diverge). Consumers that need the tree (the
// raf-site-lint meta-test's temp copy) copy THIS list instead of all 14 MB of `public/`; the test then
// asserts copy-set == read-set.
function enumerateRafCensusFiles(repoRoot) {
  const root = repoRoot || MONOREPO_ROOT;
  const publicDir = path.join(root, PROJECT_DIR_NAME, 'public');
  const indexHtml = path.join(publicDir, 'index.html');
  const jsDir = path.join(publicDir, 'js');
  const jsFiles = fs.existsSync(jsDir) ? walkJsFiles(jsDir, []).map((full) => relPosix(root, full)) : [];
  return [relPosix(root, indexHtml), ...jsFiles.sort()];
}

function censusRequestAnimationFrameSites(repoRoot) {
  const root = repoRoot || MONOREPO_ROOT;
  const publicDir = path.join(root, PROJECT_DIR_NAME, 'public');
  const indexHtml = path.join(publicDir, 'index.html');
  const jsDir = path.join(publicDir, 'js');
  const sites = [];
  const errs = [];
  if (!fs.existsSync(indexHtml) || !fs.existsSync(jsDir)) {
    // No silent empty census: a caller that points the census at the wrong root must get an error,
    // not "0 sites" (a lint that cannot see the tree would pass vacuously).
    errs.push(`missing ${path.relative(root, publicDir) || '.'} under ${root}: expected the CTM client tree`);
  } else {
    censusIndexHtmlInlineScripts(indexHtml, root, sites, errs);
    censusJsDir(jsDir, root, sites, errs);
  }
  const summary = {};
  for (const site of sites) summary[site.shape] = (summary[site.shape] || 0) + 1;
  return { total: sites.length, summary, sites, errs };
}

module.exports = { censusRequestAnimationFrameSites, enumerateRafCensusFiles };

if (require.main === module) {
  const repoRoot = process.argv[2] || MONOREPO_ROOT;
  const outFile = process.argv[3];
  const result = censusRequestAnimationFrameSites(repoRoot);
  if (outFile) fs.writeFileSync(outFile, JSON.stringify(result, null, 2));
  console.log(result.total, result.summary);
}
