'use strict';

// tools/test-impact-graph.js v20: the corePath/coreResolve half of the
// require-site walker, split into its own module because tools/test-impact-graph.js is frozen by
// lint/file-size-freeze.json.
//
// Rewrites the 259 relative specifiers that cross the future repo boundary into
// `corePath('<component>', '<literal>'...)` / `coreResolve('<component>', '<pkg>')`, which the graph
// could not follow: every rewritten edge would become a dynamic site and the planner would stop
// selecting the private tests that reach the core. This module maps such a call back to the file it
// names, so it stays a STATIC edge:
//
//   corePath('agent', 'brain.js')            -> packages/agent/brain.js                  (tools checkout)
//   corePath('ctm', 'lib', 'x.js')           -> packages/ctm/lib/x.js
//   corePath('root', 'parity/sandbox/x.js')  -> parity/sandbox/x.js              (root is identity)
//   coreResolve('ctm', 'better-sqlite3')     -> node_modules/better-sqlite3
//
// The substitution lives HERE and never in tools/test-impact-graph.js#resolveSpecNode:
// the export's require-edges module reuses resolveSpecNode and must keep classing a rewritten call as
// dynamic (otherwise the export's boundary count could mistake a rewritten cross-repo edge for a
// relative one).

const path = require('node:path');

// component -> its directory in the tools checkout (the empty prefix for `root`). Requiring the
// layout resolver here would add a cross-tree edge the isolation ratchet refuses, so the CTM
// directory's name is read from the shared repo-root module instead, GUARDED: the test-gate fixtures
// copy this graph and its siblings into bare temp trees that carry no shared package, where the
// require throws and the export's own directory name stands in.
const CTM_DIR = (() => {
  try { return require('@memda/shared/repo-root').CTM_DIR_CANDIDATES[0]; }
  catch { return 'packages/ctm'; /* expected: the graph is copied into bare fixture trees */ }
})();
const TOOLS_DIR = Object.freeze({ agent: 'memda', ctm: CTM_DIR, shared: 'shared', tools: 'bin', lib: 'lib', installer: 'installer', root: '' });

// The resolver's name: a bare identifier, or a member expression's property (`S.corePath(...)`),
// exactly as tools/test-impact-graph-exec.js's binScriptName reads its own resolver.
function calleeName(callee) {
  if (!callee) return null;
  if (callee.type === 'Identifier') return callee.name;
  if (callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier') return callee.property.name;
  return null;
}

function literalString(node) {
  return node && node.type === 'Literal' && typeof node.value === 'string' ? node.value : null;
}

// A repo-root target turned into the file-relative posix spec the graph resolves like any other
// relative require (`./x` / `../x`), from the requiring file's own directory.
function relativeSpec(target, fromRelPath) {
  const fromDir = path.posix.dirname(String(fromRelPath || '.'));
  const rel = path.posix.relative(fromDir, target);
  return rel.startsWith('.') ? rel : `./${rel}`;
}

// corePathSpec(node, fromRelPath) -> file-relative spec | null.
// A `corePath('<component>', '<literal>'...)` call whose arguments are ALL string literals and whose
// first names a known component, or a `coreResolve('<component>', '<pkg>')` call whose target is the
// package under that component's node_modules. Anything else -- an unknown component, a computed
// argument (`corePath(c, variable)`), another function entirely -- is null, so the caller counts the
// site dynamic exactly as before.
function corePathSpec(node, fromRelPath) {
  if (!node || node.type !== 'CallExpression') return null;
  const name = calleeName(node.callee);
  if (name !== 'corePath' && name !== 'coreResolve') return null;
  const args = node.arguments.map(literalString);
  if (!args.length || args.some((arg) => arg === null)) return null;
  if (!Object.hasOwn(TOOLS_DIR, args[0])) return null;
  const toolsDir = TOOLS_DIR[args[0]];
  if (name === 'corePath') {
    const target = [toolsDir, ...args.slice(1)].filter((segment) => segment !== '').join('/');
    return target === '' ? null : relativeSpec(target, fromRelPath);
  }
  if (args.length !== 2) return null; // coreResolve takes exactly (component, request)
  return relativeSpec([toolsDir, 'node_modules', args[1]].filter((segment) => segment !== '').join('/'), fromRelPath);
}

module.exports = { corePathSpec, TOOLS_DIR };
