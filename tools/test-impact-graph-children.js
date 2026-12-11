'use strict';

// tools/test-impact-graph.js v17: the CHILD-ENTRY edge a module creates when
// it starts another node script -- `fork(X)`, `new Worker(X)`, `spawn(process.execPath,
// [X])`. Split out of the (frozen) graph module: the parse-time half runs inside
// walkRequires (which module is a child-runtime module, and which of its values are
// candidate entry paths), the assembly-time half resolves those candidates against the
// CURRENT tree, exactly like resolveExecSpec. Only a candidate that DOES resolve to a
// tracked file becomes an edge; an unresolved call site is refused, never kept as a
// silent candidate.
//
// The exec-reference twin (v12) lives here too -- same "raw candidate, resolved at
// assembly" shape, one resolver per spec kind: EXEC_SPEC_SHAPE/isExecutablePath/
// resolveExecSpec for the `tools/<name>.js|sh` scripts a test SPAWNS.

const fs = require('node:fs');
const path = require('node:path');

function toPosix(p) { return p.split(path.sep).join('/'); }

// `childSpecs` are CHILD-ENTRY specifiers: in a module whose source requires
// child_process / worker_threads, ANY resolver-evaluable value ending in a JavaScript
// extension is a raw candidate for the script that module spawns (fork/new Worker/path
// constants handed to spawn). Same evaluator as execSpecs, same rule: only the candidates
// that name a tracked file on disk become edges.
const CHILD_SPEC_SHAPE = /\.(?:js|mjs|cjs)$/;
const CHILD_RUNTIME_MODULES = Object.freeze(new Set(['child_process', 'node:child_process', 'worker_threads', 'node:worker_threads']));

// `execSpecs` (v12) are exec-reference specifiers: ANY string literal, expression-free
// template literal, `CONST + 'lit'` concatenation, `${CONST}/lit` template, or
// path.join/resolve the resolver can evaluate, in ANY syntactic position (spawn args,
// arrays, object values), whose value ends in `tools/<name>.js|sh` or
// `tools/<name>.js|sh`. They are raw candidates; assembleGraphFromRecords keeps only
// those that name a tracked executable on disk. Unresolvable or non-existent values are
// silent (never dynamicCount).
// Both layouts: a tools checkout keeps executables in tools/; the export renames its directories and
// moves the projects under packages/ (the export transform does not rewrite regex sources).
const EXEC_SPEC_SHAPE = /(?:^|\/)(?:bin|scripts|tools)\/[A-Za-z0-9_.-]+\.(?:js|sh)$/;
// Tracked executables: scripts a test can SPAWN rather than require(). The CTM project's directory
// name comes from the ONE legacy source (packages/shared/repo-root.js); the guard covers a copied
// fixture that carries no workspace, where the export's own directory name stands in.
const CTM_ROOT_DIR = (() => {
  try { return require('@memda/shared/repo-root').CTM_DIR_CANDIDATES[0]; }
  catch { return 'packages/ctm'; /* expected: no workspace beside a copied graph */ }
})();
const EXECUTABLE_PATH_RES = [
  /^(?:bin|scripts|tools)\/[A-Za-z0-9_.-]+\.(?:js|sh)$/,
  new RegExp(`^(?:${CTM_ROOT_DIR.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}|memda|shared|create-memda)\\/bin\\/[A-Za-z0-9_.-]+\\.(?:js|sh)$`),
  /^packages\/(?:ctm|agent|shared|installer)\/(?:bin|scripts|tools)\/[A-Za-z0-9_.-]+\.(?:js|sh)$/,
];
function isExecutablePath(rel) { return EXECUTABLE_PATH_RES.some((re) => re.test(rel)); }

// resolveExecSpec(file, spec, rootDir) -> repo-relative executable path | null.
// The spec is tried against the referencing file's own directory and against
// the repo root; only an existing tracked-executable shape is an edge.
function resolveExecSpec(f, spec, rootDir) {
  if (spec.startsWith('/')) return null;
  for (const base of [path.dirname(f.absPath), rootDir]) {
    const rel = toPosix(path.relative(rootDir, path.resolve(base, spec)));
    if (rel.startsWith('..') || !isExecutablePath(rel)) continue;
    let exists = false;
    try { exists = fs.statSync(path.join(rootDir, rel)).isFile(); } catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error; }
    if (exists) return rel;
  }
  return null;
}

// resolveChildSpec(file, spec, rootDir) -> repo-relative JS path | null.
// The CHILD-ENTRY twin of resolveExecSpec: the spec is tried against the
// referencing file's own directory and against the repo root, and only an existing
// `.js/.mjs/.cjs` file inside the repo is an edge. Absolute and out-of-root specs are
// refused outright -- a child edge is a repo-relative closure row, never a foreign path.
function resolveChildSpec(f, spec, rootDir) {
  if (typeof spec !== 'string' || spec.length === 0 || path.isAbsolute(spec)) return null;
  if (/[\u0000-\u001f]/.test(spec)) return null; // a control byte names no path (fixture strings carry \0 literals)
  if (!/\.(?:js|mjs|cjs)$/.test(spec)) return null;
  for (const base of [path.dirname(f.absPath), rootDir]) {
    const rel = toPosix(path.relative(rootDir, path.resolve(base, spec)));
    if (rel.startsWith('..') || path.isAbsolute(rel) || !/\.(?:js|mjs|cjs)$/.test(rel)) continue;
    // An installed dependency is not a TRACKED file (no blob sha the digest can key on),
    // so it is not a child edge.
    if (rel.split('/').includes('node_modules')) continue;
    let isFile = false;
    try { isFile = fs.statSync(path.join(rootDir, rel)).isFile(); } catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error; }
    if (isFile) return rel;
  }
  return null;
}

// assembleChildEdges(fileRecordPairs, rootDir) -> { childEdges, childReverse }
// The child-entry half of assembleGraphFromRecords: `fileRecordPairs` is one
// `[file, record]` pair per discovered file. A candidate this module named in a
// child-runtime context that IS a tracked JS file on disk becomes an edge; the resolution
// runs here, against the CURRENT tree, so a record cached by another worktree/ref still
// resolves against the files present now.
function assembleChildEdges(fileRecordPairs, rootDir) {
  const childEdges = new Map();
  const childReverse = new Map();
  for (const [f, record] of fileRecordPairs) {
    if (!record || record.scanError) continue;
    const seenChildTargets = new Set(); // require cycles within one file: visited set per edge insert
    for (const spec of record.childSpecs || []) {
      const resolvedRel = resolveChildSpec(f, spec, rootDir);
      if (!resolvedRel || resolvedRel === f.relPath || seenChildTargets.has(resolvedRel)) continue;
      seenChildTargets.add(resolvedRel);
      if (!childEdges.has(f.relPath)) childEdges.set(f.relPath, new Set());
      childEdges.get(f.relPath).add(resolvedRel);
      if (!childReverse.has(resolvedRel)) childReverse.set(resolvedRel, new Set());
      childReverse.get(resolvedRel).add(f.relPath);
    }
  }
  return { childEdges, childReverse };
}

// serializeChildEdges(graph) -> the plain-object form stored in the graph cache;
// deserializeChildEdges(obj) -> { childEdges, childReverse }. The reverse map is rebuilt
// here so a cache hit produces the same graph a fresh build does.
function serializeChildEdges(graph) {
  const childEdges = {};
  for (const [k, v] of graph.childEdges || []) childEdges[k] = [...v];
  return { childEdges };
}

function deserializeChildEdges(obj) {
  const childEdges = new Map();
  const childReverse = new Map();
  for (const [k, targets] of Object.entries(obj.childEdges || {})) {
    childEdges.set(k, new Set(targets));
    for (const target of targets) {
      if (!childReverse.has(target)) childReverse.set(target, new Set());
      childReverse.get(target).add(k);
    }
  }
  return { childEdges, childReverse };
}

module.exports = {
  CHILD_SPEC_SHAPE, CHILD_RUNTIME_MODULES, EXEC_SPEC_SHAPE, isExecutablePath, resolveExecSpec,
  resolveChildSpec, assembleChildEdges, serializeChildEdges, deserializeChildEdges,
};
