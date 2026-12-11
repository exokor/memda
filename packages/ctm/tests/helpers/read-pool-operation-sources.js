'use strict';

// TEST-ONLY. Locates the ACTUAL owner of every read-pool operation case and returns that owner's own
// case body, sliced out of the real bytes of the file that implements it.
//
// Why: packages/ctm/workers/read-pool-worker.js is a split entry. Its `_runOp`
// switch keeps the op NAMES -- 128 of them, 45 spelled with double quotes on stacked labels -- and
// hands whole groups to SEVEN exported async leaves in THREE worker-private modules:
//
//   workers/read-pool-worker/runtime-projection-ops.js   runRuntimeProjectionOp, runRuntimeHistoryOp
//   workers/read-pool-worker/conversation-page-ops.js    runConversationProjectionOp,
//                                                        runConversationPageOp, runHistoryRenderOp
//   workers/read-pool-worker/transcript-history-ops.js   runTranscriptReadOp, runTranscriptHistoryOp
//
// The three ORIGINAL guarded cases (getHostedRuntimeStorageContext,
// readConversationProjectionDiagnostics, buildSessionMessagesPageResponseFromRows) deliberately stay
// in the worker, so they still resolve to the entry's own text.
//
// A `workerSource.indexOf("case 'op':")` over that entry reads a `-1` slice for every moved op (the
// moved labels are double-quoted) and never sees a moved body at all. This helper parses the real
// text with acorn and resolves each case to its true owner.
//
// It is a LOCATOR, never a compiler: no rewrite, no virtual/archived flattening, no fabricated file
// name, and no fallback to dead text. Every returned block is a slice of a real file at its own path
// (a leaf body keeps its own `require('../../lib/...')` spelling).
//
// The leaf table below is CLOSED: seven export names over three module URIs. A fourth module, an
// arbitrary path or an unknown export is refused rather than guessed at.
//
// The PHYSICAL precondition (the module state object) is proved on the real bytes, never on a
// normalization of them. The canonical binding member and the ACTUAL dispatcher (the manifest's own
// `names._runOp` file) must each bind `S` exactly once, at Program level, to
// `require(<the manifest's state file>)` -- never shadowed, never reassigned, never a different
// module. The dispatcher's own case arm for a delegated op must return the state call `S.<leaf>`,
// and across the whole manifest cohort `S.<leaf>` must be written exactly once: the canonical
// `S.<leaf> = <local>.<leaf>` install. Any other assignment, compound assignment, update, `delete`
// or computed write to that leaf fails closed; an unresolved computed `S[...]` write fails closed
// too, because it could name any leaf.
//
// Fail-closed: an unprovable delegation -- wrong require specifier, unbound/rebound/shadowed leaf, a
// second write to the same state leaf, a wrong state import, missing or duplicated export, missing or
// duplicated case, wrong forwarded identifiers, or a dependency object that is not the leaf's own
// formal destructuring -- throws.

const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');

const { readLogicalSource } = require('./source-slice');

const logical = require('../../../../tools/logical-source.js');
// Resolve the real helper dependency so the same bounded locator works in private and OSS layouts,
// including a static proof that symlinks the canonical source reader into its scratch fixture.
const CTM_ROOT = path.resolve(path.dirname(require.resolve('./source-slice')), '..', '..');
const ENTRY_REL = path.relative(logical.repoRoot(), path.join(CTM_ROOT, 'workers', 'read-pool-worker.js')).split(path.sep).join('/');
const ENTRY_FUNCTION = '_runOp';
const LEAF_DIR_REL = ENTRY_REL.slice(0, -3);
const ENV_LEAF_SPECIFIER = './read-pool-environment';
const ENV_LEAF_REL = path.posix.join(path.posix.dirname(ENTRY_REL), 'read-pool-environment.js');

// The closed leaf table: export name -> module role. Module URIs are derived from the role, so this
// table can only ever name one of the three worker-private modules.
const LEAF_MODULES = Object.freeze({
  runRuntimeProjectionOp: 'runtime-projection-ops',
  runRuntimeHistoryOp: 'runtime-projection-ops',
  runConversationProjectionOp: 'conversation-page-ops',
  runConversationPageOp: 'conversation-page-ops',
  runHistoryRenderOp: 'conversation-page-ops',
  runTranscriptReadOp: 'transcript-history-ops',
  runTranscriptHistoryOp: 'transcript-history-ops',
});
const MODULE_ROLES = Object.freeze(['runtime-projection-ops', 'conversation-page-ops', 'transcript-history-ops']);
// The fixed override roles a proof fixture may replace. 'binding' and 'dispatcher' are the two split
// files that must carry the state binding; the dispatcher is resolved from the canonical manifest's
// own `names._runOp`, so no proof can point this locator at a caller-supplied path.
const OVERRIDE_ROLES = Object.freeze(['entry', 'binding', 'dispatcher', ...MODULE_ROLES]);

function moduleRel(role) {
  return `${LEAF_DIR_REL}/${role}.js`;
}

function fail(message) {
  throw new Error(`read-pool-operation-sources: ${message}`);
}

function parseSource(text, label) {
  if (typeof text !== 'string' || text.length === 0) fail(`${label}: empty source text`);
  try {
    return acorn.parse(text, { ecmaVersion: 'latest', sourceType: 'script' });
  } catch (error) {
    fail(`${label}: not parseable as a CommonJS script (${error.message})`);
  }
}

function walk(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (typeof node.type === 'string') visit(node);
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end') continue;
    const value = node[key];
    if (Array.isArray(value)) {
      for (const entry of value) walk(entry, visit);
    } else if (value && typeof value === 'object') {
      walk(value, visit);
    }
  }
}

function declarationNode(ast, name, label) {
  const found = ast.body.filter((node) => node.type === 'FunctionDeclaration'
    && node.id && node.id.name === name);
  if (found.length === 0) fail(`${label}: no top-level function declaration named ${name}`);
  if (found.length > 1) fail(`${label}: ${found.length} top-level declarations of ${name}`);
  return found[0];
}

// The function's OWN direct `switch (op)`. A nested switch inside a nested function is another
// owner's business, and any other discriminant is a structural change this locator refuses to guess
// through.
function switchOf(fn, label) {
  const switches = fn.body.body.filter((statement) => statement.type === 'SwitchStatement');
  if (switches.length !== 1) fail(`${label}: expected exactly one direct switch, found ${switches.length}`);
  const statement = switches[0];
  if (statement.discriminant.type !== 'Identifier' || statement.discriminant.name !== 'op') {
    fail(`${label}: the switch discriminant must be the identifier op`);
  }
  return statement;
}

// Case labels come from literal case VALUES, never from a quote-sensitive regex: a moved arm is
// spelled `case "op":` while an inline one is `case 'op':`, and both are the same operation.
// `default` is not an operation and is never returned; a non-literal or duplicated label fails closed.
function planCases(statement, label) {
  const plan = statement.cases.map((node, index) => {
    if (node.test === null) return { index, node, name: null };
    if (node.test.type !== 'Literal' || typeof node.test.value !== 'string') {
      fail(`${label}: case ${index} is not a literal string label`);
    }
    return { index, node, name: node.test.value };
  });
  const byName = new Map();
  for (const entry of plan) {
    if (entry.name === null) continue;
    if (byName.has(entry.name)) fail(`${label}: duplicate case label ${entry.name}`);
    byName.set(entry.name, entry.index);
  }
  return { plan, byName };
}

// The arm a stacked label falls through to: the next NON-EMPTY case in the SAME switch, so the block
// of `a` is its label plus the body it actually shares (`case 'a':\n case 'b':\n   return ...`).
function armIndex(plan, index, label) {
  let current = index;
  while (current < plan.length && plan[current].node.consequent.length === 0) current += 1;
  if (current >= plan.length) fail(`${label}: the case at ${index} is an empty label with no arm`);
  return current;
}

function caseBlockText(text, plan, index, label) {
  const arm = armIndex(plan, index, label);
  const consequent = plan[arm].node.consequent;
  return text.slice(plan[index].node.start, consequent[consequent.length - 1].end);
}

function soleReturnCall(consequent) {
  if (consequent.length !== 1) return null;
  const statement = consequent[0];
  if (statement.type !== 'ReturnStatement' || !statement.argument) return null;
  if (statement.argument.type !== 'CallExpression') return null;
  if (statement.argument.callee.type !== 'Identifier') return null;
  return statement.argument;
}

// The delegation must forward exactly the three parameters, and the fourth argument must be an object
// literal of ordinary own dependency properties (shorthand identifiers: no spread, no computed key,
// no method, no getter/setter, no aliasing).
function forwardedIdentifiers(argument, label) {
  const args = argument.arguments;
  if (args.length !== 4) fail(`${label}: a leaf call must forward op, payload, task and one deps object`);
  const expected = ['op', 'payload', 'task'];
  for (let index = 0; index < expected.length; index += 1) {
    const node = args[index];
    if (node.type !== 'Identifier' || node.name !== expected[index]) {
      fail(`${label}: argument ${index + 1} must forward the identifier ${expected[index]}`);
    }
  }
  const deps = args[3];
  if (deps.type !== 'ObjectExpression') fail(`${label}: the fourth argument must be a dependency object`);
  const names = [];
  for (const property of deps.properties) {
    if (property.type !== 'Property') fail(`${label}: the dependency object may not contain a spread`);
    if (property.kind !== 'init' || property.method || property.computed) {
      fail(`${label}: every dependency must be an ordinary own property`);
    }
    if (property.key.type !== 'Identifier' || property.value.type !== 'Identifier'
      || property.value.name !== property.key.name) {
      fail(`${label}: every dependency must be the shorthand of its own name (no aliasing)`);
    }
    names.push(property.key.name);
  }
  if (new Set(names).size !== names.length) fail(`${label}: the dependency object repeats a name`);
  return new Set(names);
}

function leafFormals(fn, label) {
  if (!fn.async) fail(`${label}: the leaf entrypoint must be async`);
  const params = fn.params;
  if (params.length !== 4) fail(`${label}: the leaf entrypoint must take four parameters`);
  const expected = ['op', 'payload', 'task'];
  for (let index = 0; index < expected.length; index += 1) {
    if (params[index].type !== 'Identifier' || params[index].name !== expected[index]) {
      fail(`${label}: leaf parameter ${index + 1} must be ${expected[index]}`);
    }
  }
  if (params[3].type !== 'ObjectPattern') {
    fail(`${label}: the leaf's fourth parameter must be a destructuring pattern`);
  }
  const names = [];
  for (const property of params[3].properties) {
    if (property.type !== 'Property' || property.kind !== 'init' || property.computed
      || property.key.type !== 'Identifier' || property.value.type !== 'Identifier'
      || property.key.name !== property.value.name) {
      fail(`${label}: the leaf's destructuring must list plain shorthand dependency names`);
    }
    names.push(property.key.name);
  }
  if (new Set(names).size !== names.length) fail(`${label}: the leaf's destructuring repeats a name`);
  return new Set(names);
}

function exportedNames(ast, label) {
  const writes = [];
  walk(ast, (node) => {
    if (node.type !== 'AssignmentExpression' || node.left.type !== 'MemberExpression') return;
    const object = node.left.object;
    if (object.type !== 'Identifier') return;
    const key = node.left.computed ? node.left.property.value : node.left.property.name;
    if (object.name === 'exports' || (object.name === 'module' && key === 'exports')) writes.push(node);
  });
  if (writes.length !== 1) fail(`${label}: expected one canonical module.exports assignment`);
  const assignment = writes[0];
  for (const statement of ast.body) {
    if (statement.type === 'FunctionDeclaration'
      || (statement.type === 'ExpressionStatement'
        && (statement.expression === assignment || statement.directive === 'use strict'))) continue;
    fail(`${label}: a leaf module may only declare its functions and its single export object`);
  }
  if (!ast.body.some((node) => node.type === 'ExpressionStatement' && node.expression === assignment)
    || assignment.operator !== '=' || assignment.left.computed
    || assignment.left.object.name !== 'module' || assignment.left.property.name !== 'exports'
    || assignment.right.type !== 'ObjectExpression') {
    fail(`${label}: exports must be a single Program-level object assignment`);
  }
  const names = new Set();
  for (const property of assignment.right.properties) {
    if (property.type !== 'Property' || property.computed || property.kind !== 'init'
      || property.key.type !== 'Identifier' || property.value.type !== 'Identifier'
      || property.key.name !== property.value.name || names.has(property.key.name)) {
      fail(`${label}: every exported leaf must bind its own unique function identity`);
    }
    declarationNode(ast, property.value.name, label);
    names.add(property.key.name);
  }
  if (names.size === 0) fail(`${label}: the module exports nothing`);
  return names;
}

function isRequireLiteral(init) {
  return init && init.type === 'CallExpression' && init.callee.type === 'Identifier'
    && init.callee.name === 'require' && init.arguments.length === 1
    && init.arguments[0].type === 'Literal' && typeof init.arguments[0].value === 'string';
}

// The leaf must be BOUND in the tree from the exact module URI, in the block that requires it:
//   { const t = require('../<role>'); S.<leaf> = t.<leaf>; ... }
// The require-local is resolved per BLOCK (the split emits one such block per module), never by
// name across the whole file. An unbound, rebound or aliased leaf fails closed.
function bindingsInBlock(block, label) {
  const locals = new Map();
  for (const statement of block.body) {
    if (statement.type !== 'VariableDeclaration') continue;
    for (const declarator of statement.declarations) {
      if (declarator.id.type === 'Identifier' && isRequireLiteral(declarator.init)) {
        locals.set(declarator.id.name, declarator.init.arguments[0].value);
      }
    }
  }
  const bindings = [];
  for (const statement of block.body) {
    if (statement.type !== 'ExpressionStatement' || statement.expression.type !== 'AssignmentExpression') continue;
    const node = statement.expression;
    const left = node.left;
    const right = node.right;
    if (left.type !== 'MemberExpression' || left.computed || left.object.type !== 'Identifier'
      || left.object.name !== 'S' || left.property.type !== 'Identifier') continue;
    if (right.type !== 'MemberExpression' || right.computed || right.object.type !== 'Identifier'
      || right.property.type !== 'Identifier' || right.property.name !== left.property.name) continue;
    if (!locals.has(right.object.name)) continue;
    bindings.push({
      leaf: left.property.name, local: right.object.name, specifier: locals.get(right.object.name), node,
    });
  }
  if (bindings.length === 0 && label === undefined) return [];
  return bindings;
}

function blockBindings(ast) {
  const blocks = [ast];
  walk(ast, (node) => { if (node.type === 'BlockStatement') blocks.push(node); });
  return blocks.flatMap((block) => bindingsInBlock(block));
}

// Exactly one canonical install for the leaf, and it is the assignment node the cohort scan below
// must then match. A leaf bound zero times (disconnected) or twice (duplicated install) fails closed.
function canonicalLeafBinding(ast, leaf, label) {
  const bound = blockBindings(ast).filter((binding) => binding.leaf === leaf);
  if (bound.length === 0) fail(`${label}: S.${leaf} is never bound in the tree`);
  if (bound.length > 1) fail(`${label}: S.${leaf} is bound ${bound.length} times`);
  return bound[0];
}

function bindsLeaf(ast, leaf) {
  return blockBindings(ast).some((binding) => binding.leaf === leaf);
}

// A binding pattern that names `S`: a plain identifier, or `S` inside an object/array pattern with
// defaults and rest elements resolved. Used only to find a SECOND, shadowing binding of the state
// object; it never rewrites anything.
function patternBinds(node, name) {
  if (!node) return false;
  if (node.type === 'Identifier') return node.name === name;
  if (node.type === 'AssignmentPattern') return patternBinds(node.left, name);
  if (node.type === 'RestElement') return patternBinds(node.argument, name);
  if (node.type === 'ObjectPattern') {
    return node.properties.some((property) => patternBinds(
      property.type === 'RestElement' ? property.argument : property.value, name,
    ));
  }
  if (node.type === 'ArrayPattern') return node.elements.some((element) => patternBinds(element, name));
  return false;
}

// Every place `S` is bound or written in one parsed file. A split file must expose EXACTLY ONE
// binding site -- its Program-level `const S = require(<state>)` -- so a shadowing parameter or
// block-scoped redeclaration, or a `S = ...` / `S++` rebind, shows up here as an extra site.
function sBindingSites(ast) {
  const sites = [];
  walk(ast, (node) => {
    if (node.type === 'VariableDeclarator' && patternBinds(node.id, 'S')) sites.push({ kind: 'declaration', node });
    if ((node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression')
      && node.id && node.id.name === 'S') sites.push({ kind: 'function name', node });
    if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression'
      || node.type === 'ArrowFunctionExpression') {
      for (const param of node.params || []) if (patternBinds(param, 'S')) sites.push({ kind: 'parameter', node });
    }
    if (node.type === 'CatchClause' && patternBinds(node.param, 'S')) sites.push({ kind: 'catch parameter', node });
    if (node.type === 'ClassDeclaration' && node.id && node.id.name === 'S') sites.push({ kind: 'class name', node });
    if (node.type === 'AssignmentExpression' && node.left.type === 'Identifier' && node.left.name === 'S') {
      sites.push({ kind: 'reassignment', node });
    }
    if (node.type === 'UpdateExpression' && node.argument.type === 'Identifier' && node.argument.name === 'S') {
      sites.push({ kind: 'update', node });
    }
  });
  return sites;
}

// The repository-relative file a relative require specifier names, resolved from the requiring file's
// own directory (`.js` appended when the specifier carries no extension).
function resolvedSpecifier(fileRel, specifier) {
  const joined = path.posix.normalize(path.posix.join(path.posix.dirname(fileRel), specifier));
  return joined.endsWith('.js') ? joined : `${joined}.js`;
}

// The physical precondition: `fileRel` must bind `S` exactly once, at Program level, as
// `const S = require(<the canonical state file>)`, with no shadowing binding and no rebind.
function stateBinding(ast, fileRel, stateRel, label) {
  const top = [];
  for (const statement of ast.body) {
    if (statement.type !== 'VariableDeclaration') continue;
    for (const declarator of statement.declarations) {
      if (declarator.id.type === 'Identifier' && declarator.id.name === 'S') top.push({ statement, declarator });
    }
  }
  if (top.length !== 1) fail(`${label}: expected exactly one Program-level S binding, found ${top.length}`);
  const { statement, declarator } = top[0];
  if (statement.kind !== 'const') fail(`${label}: the Program-level S binding must be const`);
  if (!isRequireLiteral(declarator.init)) fail(`${label}: the Program-level S binding must be a literal require`);
  const specifier = declarator.init.arguments[0].value;
  const resolved = resolvedSpecifier(fileRel, specifier);
  if (resolved !== stateRel) {
    fail(`${label}: S must come from the canonical state file ${stateRel}, found ${specifier} -> ${resolved}`);
  }
  const sites = sBindingSites(ast);
  if (sites.length !== 1) {
    fail(`${label}: S is bound or written ${sites.length} times `
      + `(${sites.map((site) => site.kind).join(', ')}); it must be one unshadowed Program-level binding`);
  }
  return specifier;
}

// What a member expression on the state object writes: the static key when it can be resolved, or
// `key: null` for a computed write whose property is not a literal -- which could name ANY leaf, so
// callers fail closed on it rather than assuming one.
function stateMemberKey(member) {
  if (!member || member.type !== 'MemberExpression') return null;
  if (member.object.type !== 'Identifier' || member.object.name !== 'S') return null;
  if (!member.computed) {
    return member.property.type === 'Identifier' ? { computed: false, key: member.property.name } : null;
  }
  if (member.property.type === 'Literal' && typeof member.property.value === 'string') {
    return { computed: true, key: member.property.value };
  }
  return { computed: true, key: null };
}

// Every write to the state object in one file: plain/compound assignment, update (`S.x++`) and
// `delete S.x`, computed or not.
function stateWrites(ast) {
  const writes = [];
  walk(ast, (node) => {
    const target = node.type === 'AssignmentExpression' ? node.left
      : (node.type === 'UpdateExpression' || (node.type === 'UnaryExpression' && node.operator === 'delete'))
        ? node.argument : null;
    if (!target) return;
    const key = stateMemberKey(target);
    if (key) writes.push({ kind: node.type, ...key, node });
  });
  return writes;
}

// Across the WHOLE manifest cohort the leaf must be written exactly once -- the canonical install --
// and no unresolved computed `S[...]` write may exist anywhere in the family.
function leafWriteInventory(cohort, leaf, label) {
  const unresolved = new Set();
  const targets = [];
  for (const file of cohort) {
    for (const write of stateWrites(file.ast)) {
      if (write.key === null) { unresolved.add(file.relPath); continue; }
      if (write.key === leaf) targets.push({ file: file.relPath, write });
    }
  }
  for (const relPath of unresolved) {
    fail(`${label}: ${relPath} contains a computed S[...] write that cannot be resolved to a fixed leaf`);
  }
  return targets;
}

// The ACTUAL dispatcher (the manifest's own `names._runOp` file) must select this op and return the
// state call `S.<leaf>(...)` -- the physical call, not a normalization of it. The callee there is a
// member expression (`S.<leaf>`), never a bare identifier, so this is its own single-return shape
// rather than `soleReturnCall` (which reads the LOGICAL view, where the callee is inlined).
function soleReturnExpression(consequent) {
  if (consequent.length !== 1) return null;
  const statement = consequent[0];
  if (statement.type !== 'ReturnStatement' || !statement.argument) return null;
  return statement.argument.type === 'CallExpression' ? statement.argument : null;
}

function dispatcherArm(ast, op, leaf, label) {
  const fn = declarationNode(ast, ENTRY_FUNCTION, label);
  const plan = planCases(switchOf(fn, label), label);
  if (!plan.byName.has(op)) fail(`${label}: the dispatcher has no case for ${op}`);
  const arm = armIndex(plan.plan, plan.byName.get(op), label);
  const call = soleReturnExpression(plan.plan[arm].node.consequent);
  if (!call) fail(`${label}: the dispatcher arm for ${op} is not a single return of a call`);
  const callee = call.callee;
  if (callee.type !== 'MemberExpression' || callee.computed || callee.object.type !== 'Identifier'
    || callee.object.name !== 'S' || callee.property.type !== 'Identifier'
    || callee.property.name !== leaf) {
    fail(`${label}: the dispatcher arm for ${op} must return the state call S.${leaf}`);
  }
  return call;
}

function lineCount(text) {
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines.length;
}

function mutated(text, from, to, label) {
  if (!text.includes(from)) fail(`${label}: the proof mutation has no target in the real text`);
  return text.replace(from, to);
}

// Fail-closed proof fixtures (TEST-ONLY), seeded from the ACTUAL seven-leaf map. Each entry mutates
// exactly ONE thing in the REAL bytes of a FIXED role -- the entry, the file that binds the leaves,
// the manifest's own `names._runOp` dispatcher, or one of the three leaf modules -- so a proof can
// never point the locator at an arbitrary path. A mutation whose target is gone throws instead of
// passing.
const PROOF_OP = 'latestContextTruthBatch';
const PROOF_LEAF = 'runRuntimeProjectionOp';
const PROOF_CALL = `return ${PROOF_LEAF}(op, payload, task, {`;
// The real spellings a `binding`/`dispatcher` fixture mutates. Both files spell the state binding
// identically ('../state' from their own directory), and the canonical install is the leaf-table
// one; a fixture that cannot find them throws.
const PROOF_STATE_BINDING = "const S = require('../state');";
const PROOF_INSTALL = `S.${PROOF_LEAF} = __split_t.${PROOF_LEAF}; `;
const PROOF_DISPATCH_ARM = `return S.${PROOF_LEAF}(op, payload, task, {`;

function caseLabelSpelling(text, op, label) {
  if (text.includes(`case '${op}':`)) return `case '${op}':`;
  if (text.includes(`case "${op}":`)) return `case "${op}":`;
  fail(`${label}: the operation ${op} has no literal case label in the real text`);
}

function buildRejectionProofs(entryText, bindingText, moduleText, dispatcherText) {
  const runtimeProjection = moduleText('runtime-projection-ops');
  const proofLabel = caseLabelSpelling(entryText, PROOF_OP, 'duplicated op');
  return [
    ['a leaf that is never bound in the tree', {
      binding: mutated(bindingText, PROOF_INSTALL, '', 'disconnected binding'),
    }],
    ['a leaf required from a decoy module', {
      binding: mutated(bindingText, "require('../runtime-projection-ops')",
        "require('../runtime-projection-ops-decoy')", 'wrong import'),
    }],
    ['a leaf the module no longer exports', {
      'runtime-projection-ops': mutated(runtimeProjection,
        'module.exports = { runRuntimeProjectionOp, runRuntimeHistoryOp };',
        'module.exports = { runRuntimeProjectionOpMoved, runRuntimeHistoryOp };', 'missing export'),
    }],
    ['a leaf exported under the right name but bound to another function', {
      'runtime-projection-ops': mutated(runtimeProjection,
        'module.exports = { runRuntimeProjectionOp, runRuntimeHistoryOp };',
        'module.exports = { runRuntimeProjectionOp: runRuntimeHistoryOp, runRuntimeHistoryOp };', 'wrong export binding'),
    }],
    ['a valid export followed by a replacement object', {
      'runtime-projection-ops': `${runtimeProjection}\nmodule.exports = { runRuntimeHistoryOp };\n`,
    }],
    ['a moved operation renamed to an unknown logical callee', {
      entry: mutated(entryText, PROOF_CALL, 'return runBrandNewOp(op, payload, task, {', 'unknown logical leaf'),
    }],
    ['a moved operation disguised as a declared entry-local helper', {
      entry: mutated(entryText, PROOF_CALL, 'return _transferJson(op, payload, task, {', 'entry-local decoy'),
    }],
    ['an exported leaf replaced by a later property write', {
      'runtime-projection-ops': `${runtimeProjection}\nmodule.exports.runRuntimeProjectionOp = runRuntimeHistoryOp;\n`,
    }],
    ['a leaf call that forwards the wrong identifiers', {
      entry: mutated(entryText, PROOF_CALL, `return ${PROOF_LEAF}(payload, op, task, {`, 'wrong args'),
    }],
    ['a dependency the leaf does not destructure', {
      entry: mutated(entryText, PROOF_CALL, `${PROOF_CALL}\n        _decoyDependency,`, 'extra dependency'),
    }],
    ['a duplicated operation label', {
      entry: mutated(entryText, proofLabel, `${proofLabel}\n    ${proofLabel}`, 'duplicated op'),
    }],
    ['a moved op whose module lost its case', {
      'runtime-projection-ops': mutated(runtimeProjection, `case '${PROOF_OP}':`,
        `case '${PROOF_OP}-moved':`, 'missing helper case'),
    }],
    ['an override key that is not a fixed role', {
      'read-pool-worker.js': entryText,
    }],
    // The physical state-object preconditions. Each mutates one fixed role: a second write to the
    // SAME state leaf (plain, delete, computed), a state binding that names another module, a
    // shadowing `S` binding, and a dispatcher that lost either its state binding or its S.<leaf> arm.
    ['a second plain write to the same state leaf', {
      binding: mutated(bindingText, PROOF_INSTALL, `${PROOF_INSTALL}S.${PROOF_LEAF} = null; `, 'plain leaf reassignment'),
    }],
    ['a deleted state leaf', {
      binding: mutated(bindingText, PROOF_INSTALL, `${PROOF_INSTALL}delete S.${PROOF_LEAF}; `, 'deleted leaf'),
    }],
    ['a computed write to the same state leaf', {
      binding: mutated(bindingText, PROOF_INSTALL, `${PROOF_INSTALL}S['${PROOF_LEAF}'] = null; `, 'computed leaf write'),
    }],
    ['a state binding aliased to a different module', {
      binding: mutated(bindingText, PROOF_STATE_BINDING, "const S = require('../state-moved');", 'wrong state import'),
    }],
    ['a shadowed state binding', {
      binding: mutated(bindingText, PROOF_STATE_BINDING,
        `${PROOF_STATE_BINDING}\nfunction __shadowedState(S) { return S; }`, 'shadowed state binding'),
    }],
    ['a dispatcher that lost its state binding', {
      dispatcher: mutated(dispatcherText, PROOF_STATE_BINDING, "const S = require('../state-moved');", 'dispatcher state import'),
    }],
    ['a dispatcher arm that calls a different state leaf', {
      dispatcher: mutated(dispatcherText, PROOF_DISPATCH_ARM,
        'return S.runRuntimeHistoryOp(op, payload, task, {', 'disconnected dispatcher'),
    }],
  ].map(([why, overrides]) => ({ why, overrides, op: PROOF_OP }));
}

function inspect(options = {}) {
  const overrides = options.overrides || {};
  for (const key of Object.keys(overrides)) {
    if (!OVERRIDE_ROLES.includes(key)) fail(`unknown override role: ${key}`);
    if (typeof overrides[key] !== 'string' || overrides[key].length === 0) {
      fail(`override role ${key} must be a nonempty source string`);
    }
  }
  const root = path.resolve(options.root || logical.repoRoot());

  // The canonical manifest is the family's declaration. A split entry without one is a broken split,
  // not a pre-split tree, so this fails closed (no directory fallback anywhere below).
  const manifest = logical.manifestFor(ENTRY_REL, { root });
  const manifestFiles = manifest && Array.isArray(manifest.files)
    ? manifest.files.map((file) => {
      if (typeof file !== 'string' || !file || path.isAbsolute(file) || file.includes('\\')
        || file.split('/').includes('..')) {
        fail(`the manifest declares a non repository-relative member: ${String(file)}`);
      }
      return file;
    })
    : null;

  // The canonical manifest's own state file and its `_runOp` dispatcher. Both are repository-relative
  // and must be declared family members; no caller-supplied path reaches either.
  const manifestState = manifest && typeof manifest.state === 'string' && manifest.state ? manifest.state : null;
  const dispatcherRel = manifest && manifest.names && typeof manifest.names[ENTRY_FUNCTION] === 'string'
    ? manifest.names[ENTRY_FUNCTION] : null;

  function requireManifest(label) {
    if (!manifestFiles) fail(`${label}: the entry has no canonical split manifest`);
    for (const [what, relPath] of [['state', manifestState], [`names.${ENTRY_FUNCTION}`, dispatcherRel]]) {
      if (!relPath) fail(`${label}: the canonical manifest declares no ${what} file`);
      if (path.isAbsolute(relPath) || relPath.includes('\\') || relPath.split('/').includes('..')) {
        fail(`${label}: the manifest ${what} is not repository-relative: ${relPath}`);
      }
      if (!manifestFiles.includes(relPath)) {
        fail(`${label}: the manifest ${what} ${relPath} is not a declared family member`);
      }
    }
    return { stateRel: manifestState, dispatcherRel };
  }

  const entryText = Object.hasOwn(overrides, 'entry')
    ? overrides.entry
    : readLogicalSource(ENTRY_REL, { root });
  const entryAst = parseSource(entryText, 'entry');
  const entryPlan = planCases(switchOf(declarationNode(entryAst, ENTRY_FUNCTION, 'entry'), 'entry'), 'entry');

  const fileText = new Map();
  function readMember(relPath) {
    if (!fileText.has(relPath)) {
      fileText.set(relPath, fs.readFileSync(path.join(root, relPath), 'utf8'));
    }
    return fileText.get(relPath);
  }

  // The bytes of one manifest member, honouring a proof override for its FIXED role only: the split
  // entry, the canonical binding member, the manifest's own `_runOp` dispatcher, or a leaf module.
  function textFor(relPath) {
    if (relPath === ENTRY_REL && Object.hasOwn(overrides, 'entry')) return overrides.entry;
    if (manifestFiles && relPath === bindingFile() && Object.hasOwn(overrides, 'binding')) return overrides.binding;
    if (dispatcherRel === relPath && Object.hasOwn(overrides, 'dispatcher')) return overrides.dispatcher;
    for (const role of MODULE_ROLES) {
      if (relPath === moduleRel(role) && Object.hasOwn(overrides, role)) return overrides[role];
    }
    return readMember(relPath);
  }

  const astCache = new Map();
  function fileAst(relPath, label) {
    if (!astCache.has(relPath)) astCache.set(relPath, parseSource(textFor(relPath), label || relPath));
    return astCache.get(relPath);
  }

  // The whole canonical manifest cohort: every declared member's OWN bytes (the entry is the 23-line
  // split loader here, not the logical reconstruction -- this is the physical precondition).
  function cohort() {
    return manifestFiles.map((relPath) => ({ relPath, ast: fileAst(relPath, relPath) }));
  }

  // The file in the canonical manifest that binds the leaves. Discovery uses the real bytes only.
  let bindingFileRel = null;
  function bindingFile() {
    if (bindingFileRel) return bindingFileRel;
    const candidates = (manifestFiles || []).filter((file) => file !== ENTRY_REL);
    for (const file of candidates) {
      const ast = parseSource(readMember(file), file);
      if (Object.keys(LEAF_MODULES).some((leaf) => bindsLeaf(ast, leaf))) {
        bindingFileRel = file;
        break;
      }
    }
    if (!bindingFileRel) fail('no manifest member binds the worker leaf modules');
    return bindingFileRel;
  }

  const moduleCache = new Map();
  function leafModule(role) {
    if (moduleCache.has(role)) return moduleCache.get(role);
    const relPath = moduleRel(role);
    const text = Object.hasOwn(overrides, role) ? overrides[role] : readMember(relPath);
    const ast = parseSource(text, role);
    const module = { role, relPath, text, ast };
    moduleCache.set(role, module);
    return module;
  }

  // Resolve one op: the entry itself, or the leaf module the entry delegates to.
  function ownerFor(op) {
    if (typeof op !== 'string' || !op) fail('blockFor: op must be a nonempty string');
    if (!entryPlan.byName.has(op)) fail(`unknown read-pool operation: ${op}`);
    const index = entryPlan.byName.get(op);
    const arm = armIndex(entryPlan.plan, index, 'entry');
    const call = soleReturnCall(entryPlan.plan[arm].node.consequent);
    const leaf = call ? call.callee.name : null;
    const { stateRel, dispatcherRel: dispatcherFile } = requireManifest(`entry (${op})`);
    const dispatcherAst = fileAst(dispatcherFile, 'dispatcher');
    const physicalPlan = planCases(switchOf(declarationNode(dispatcherAst, ENTRY_FUNCTION, 'dispatcher'), 'dispatcher'), 'dispatcher');
    if (!physicalPlan.byName.has(op)) fail(`${op}: the actual dispatcher has no matching case`);
    const physicalArm = armIndex(physicalPlan.plan, physicalPlan.byName.get(op), 'dispatcher');
    const physicalCall = soleReturnExpression(physicalPlan.plan[physicalArm].node.consequent);
    const physicalCallee = physicalCall && physicalCall.callee;
    const physicalLeaf = physicalCallee && physicalCallee.type === 'MemberExpression'
      && !physicalCallee.computed && physicalCallee.object.type === 'Identifier'
      && physicalCallee.object.name === 'S' && physicalCallee.property.type === 'Identifier'
      && Object.hasOwn(LEAF_MODULES, physicalCallee.property.name) ? physicalCallee.property.name : null;
    if (physicalLeaf && leaf !== physicalLeaf) {
      fail(`${op}: the logical arm must retain its actual dispatcher leaf ${physicalLeaf}`);
    }
    if (!leaf || !Object.hasOwn(LEAF_MODULES, leaf)) {
      if (call) declarationNode(entryAst, leaf, `entry-local call (${op})`);
      return { op, kind: 'entry', file: ENTRY_REL, text: caseBlockText(entryText, entryPlan.plan, index, 'entry') };
    }
    const role = LEAF_MODULES[leaf];
    const bindingRelPath = bindingFile();
    const bindingAst = fileAst(bindingRelPath, 'binding');
    const binding = canonicalLeafBinding(bindingAst, leaf, `binding (${op})`);
    const expected = `../${role}`;
    if (binding.specifier !== expected) {
      fail(`${op}: S.${leaf} must be required from exactly '${expected}', found '${binding.specifier}'`);
    }
    // The PHYSICAL precondition on the real bytes: one unshadowed Program-level state binding in the
    // canonical binding member AND in the actual dispatcher, both to the manifest's state file; the
    // dispatcher's own arm for this op returns S.<leaf>; and exactly one write to this state leaf
    // across the whole cohort -- the canonical install itself.
    stateBinding(bindingAst, bindingRelPath, stateRel, `binding (${op})`);
    stateBinding(dispatcherAst, dispatcherFile, stateRel, `dispatcher (${op})`);
    dispatcherArm(dispatcherAst, op, leaf, `dispatcher (${op})`);
    const inventory = leafWriteInventory(cohort(), leaf, `family (${op})`);
    if (inventory.length !== 1) {
      fail(`${op}: S.${leaf} must be written exactly once across the manifest family, found ${inventory.length}`);
    }
    if (inventory[0].file !== bindingRelPath || inventory[0].write.node !== binding.node) {
      fail(`${op}: the sole write to S.${leaf} is not the canonical install in ${bindingRelPath}`);
    }
    const module = leafModule(role);
    if (!exportedNames(module.ast, role).has(leaf)) fail(`${role}.js never exports ${leaf}`);
    const fn = declarationNode(module.ast, leaf, role);
    const formals = leafFormals(fn, role);
    const modulePlan = planCases(switchOf(fn, role), role);
    if (!modulePlan.byName.has(op)) {
      fail(`${module.relPath} does not own ${op}: the entry delegates to ${leaf} but the module has no such case`);
    }
    const forwarded = forwardedIdentifiers(call, `entry (${op})`);
    if (forwarded.size !== formals.size) {
      fail(`${op}: the call forwards ${forwarded.size} dependencies but ${leaf} destructures ${formals.size}`);
    }
    for (const name of forwarded) {
      if (!formals.has(name)) fail(`${op}: forwarded dependency ${name} is not destructured by ${leaf}`);
    }
    return {
      op,
      kind: 'leaf',
      leaf,
      file: module.relPath,
      text: caseBlockText(module.text, modulePlan.plan, modulePlan.byName.get(op), module.relPath),
    };
  }

  // The actual family: the canonical manifest's own files, the three bound leaf modules and the exact
  // worker env leaf the entry imports. All twelve must be real files.
  function familyFiles() {
    const label = 'familyFiles';
    if (!manifestFiles) fail(`${label}: the entry has no canonical split manifest`);
    const modules = MODULE_ROLES.map(moduleRel);
    const envLeaves = [];
    for (const file of manifestFiles) {
      const ast = parseSource(file === ENTRY_REL ? entryText : readMember(file), file);
      walk(ast, (node) => {
        if (node.type === 'CallExpression' && node.callee.type === 'Identifier'
          && node.callee.name === 'require' && node.arguments.length === 1
          && node.arguments[0].type === 'Literal' && node.arguments[0].value === ENV_LEAF_SPECIFIER) {
          envLeaves.push(file);
        }
      });
    }
    if (envLeaves.length === 0) fail(`${label}: no worker file imports the env leaf ${ENV_LEAF_SPECIFIER}`);
    const declared = [...manifestFiles, ...modules, ENV_LEAF_REL];
    const unique = [];
    for (const file of declared) {
      if (unique.includes(file)) fail(`${label}: the family declares the duplicate member ${file}`);
      unique.push(file);
    }
    for (const file of unique) {
      let stat = null;
      try { stat = fs.statSync(path.join(root, file)); } catch { stat = null; }
      if (!stat || !stat.isFile()) fail(`${label}: family member is not a real file: ${file}`);
    }
    return unique;
  }

  return {
    opNames: entryPlan.plan.filter((entry) => entry.name !== null).map((entry) => entry.name),
    hasSplitLayout: entryPlan.plan.some((entry) => {
      if (entry.name === null) return false;
      const call = soleReturnCall(entryPlan.plan[armIndex(entryPlan.plan, entry.index, 'entry')].node.consequent);
      return Boolean(call && Object.hasOwn(LEAF_MODULES, call.callee.name));
    }),
    blockFor: (op) => ownerFor(op).text,
    ownerFor,
    familyFiles,
    leafNames: () => Object.keys(LEAF_MODULES),
    rejectionProofs: () => {
      const { dispatcherRel: dispatcherFile } = requireManifest('rejectionProofs');
      return buildRejectionProofs(
        entryText,
        readMember(bindingFile()),
        (role) => leafModule(role).text,
        readMember(dispatcherFile),
      );
    },
    lineCount,
  };
}

function createReadPoolOperationSources(options) {
  return inspect(options);
}

module.exports = {
  createReadPoolOperationSources,
  ENTRY_REL,
  ENV_LEAF_REL,
  ENV_LEAF_SPECIFIER,
  LEAF_MODULES,
  MODULE_ROLES,
  moduleRel,
};
