'use strict';

// tools/test-impact-graph.js v18: the EXEC-REFERENCE half of the graph, split out of the
// (frozen) graph module. A file that SPAWNS another script -- spawnSync/execFileSync/fork of
// `tools/<name>.js|sh` -- gets an exec edge from itself to that script, so a change to the
// script selects the test that runs it. Two halves, as everywhere else in this graph:
//   * PARSE time (here): turn a spawn/exec argument in a file's own source into a raw
//     `tools/<name>.js|sh` candidate. `makeExecScanner` is the evaluator walkRequires calls for
//     every literal/template/binary/call node it visits.
//   * ASSEMBLY time (tools/test-impact-graph-children.js): `resolveExecSpec` re-resolves the raw
//     candidate against the CURRENT tree, and only a candidate that names a tracked executable
//     becomes an edge. Nothing here stats the filesystem, so a record cached by another
//     worktree still resolves against the files present now.
//
// The evaluator needs the graph's own spec resolver, so the graph hands it in once
// (`makeExecScanner({ resolveSpecNode, isPathCall, specList })`) rather than this module
// re-implementing require/read resolution -- a spawn argument resolves exactly like a
// require specifier, including `const ROOT = path.join(__dirname, '..')` consts.
//
// Two spellings of "run this repo's lint" produced NO edge,
// so the lint's contract test was never selected when the lint changed:
//   * `binScript('<name>.js', __dirname)` -- packages/shared/repo-root.js's bin-directory resolver,
//     which repo-root-join-lint FORCES on new repo-root call sites (see binScriptName below);
//   * `path.join(path.resolve(__dirname, '..'), 'bin', '<name>.js')` -- a nested path call
//     whose base is itself a CallExpression (the graph's resolveSpecNode now follows it).

const { EXEC_SPEC_SHAPE } = require('./test-impact-graph-children.js');

// A bare script NAME -- `<name>.js`/`<name>.sh`, no directory and no separator. The one shape
// binScript() can be handed as its first argument.
const BIN_SCRIPT_NAME_SHAPE = /^[A-Za-z0-9_.-]+\.(?:js|sh)$/;
// `binScript(name, fromDir, { root })`: one script name, one optional base directory, one
// optional options bag. A longer argument list is some other function that happens to share
// the name, and is not evaluated.
const BIN_SCRIPT_MAX_ARGS = 3;
// A candidate this long is not a script path; it is a whole command line or a blob, and the
// EXEC_SPEC_SHAPE tail match on it would be noise. Same bound noteExec always had.
const EXEC_CANDIDATE_MAX_LENGTH = 300;

// binScriptName(node) -> '<name>.js' | null.
// `binScript('<name>.js', __dirname)` names a script in the tree's bin directory, whose
// directory NAME is the tree's own to choose ('bin' in a tools checkout, 'tools' in the export,
// packages/shared/repo-root.js BIN_DIR_CANDIDATES). The candidate is therefore the
// layout-neutral `tools/<name>.js`: resolveExecSpec -- the half that already knows the layout --
// decides which directory really exists, exactly as it does for a literal specifier.
function binScriptName(node) {
  const callee = node.callee;
  const isBinScript = callee.type === 'Identifier' ? callee.name === 'binScript'
    : callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier' && callee.property.name === 'binScript';
  if (!isBinScript || node.arguments.length === 0 || node.arguments.length > BIN_SCRIPT_MAX_ARGS) return null;
  const first = node.arguments[0];
  if (first.type !== 'Literal' || typeof first.value !== 'string' || !BIN_SCRIPT_NAME_SHAPE.test(first.value)) return null;
  return first.value;
}

// makeExecScanner({ resolveSpecNode, isPathCall, specList }) -> { candidate, candidates }
// `candidate(node, constSpecs)` evaluates one AST node to the specifier text it would produce
// at runtime, or null when it is not a statically known string: a string literal, an
// expression-free template literal, `A + B` concatenation, a path.join/resolve call, or the
// binScript() resolver.
// `candidates(value)` is the FILTER the walk applies to that text: the EXEC_SPEC_SHAPE-shaped
// specs inside one candidate value -- the value itself, or, when the value is a command LINE
// rather than a path, each whitespace-separated token (`execSync('node bin/x.js')`).
function makeExecScanner({ resolveSpecNode, isPathCall, specList }) {
  function execCandidate(node, constSpecs) {
    if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
    if (node.type === 'TemplateLiteral') {
      let out = node.quasis[0].value.cooked;
      for (let i = 0; i < node.expressions.length; i += 1) {
        const part = resolveSpecNode(node.expressions[i], constSpecs);
        if (typeof part !== 'string') return null;
        out += part + node.quasis[i + 1].value.cooked;
      }
      return out;
    }
    if (node.type === 'BinaryExpression' && node.operator === '+') {
      const left = node.left.type === 'BinaryExpression' ? execCandidate(node.left, constSpecs) : resolveSpecNode(node.left, constSpecs);
      const right = resolveSpecNode(node.right, constSpecs);
      return typeof left === 'string' && typeof right === 'string' ? left + right : null;
    }
    if (node.type === 'CallExpression') {
      if (isPathCall(node, constSpecs)) return resolveSpecNode(node, constSpecs);
      const name = binScriptName(node);
      if (name !== null) return `tools/${name}`;
    }
    return null;
  }

  function execCandidates(value) {
    const found = [];
    for (const one of specList(value)) {
      if (typeof one !== 'string' || one.length > EXEC_CANDIDATE_MAX_LENGTH) continue;
      if (EXEC_SPEC_SHAPE.test(one)) { found.push(one); continue; }
      if (/\s/.test(one) && one.includes('/')) for (const token of one.split(/\s+/)) {
        const bare = token.replace(/^["'`]+|["'`;,)]+$/g, '');
        if (EXEC_SPEC_SHAPE.test(bare)) found.push(bare);
      }
    }
    return found;
  }

  return { candidate: execCandidate, candidates: execCandidates };
}

module.exports = { binScriptName, makeExecScanner, BIN_SCRIPT_NAME_SHAPE };
