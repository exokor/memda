'use strict';

// (this task): proof-qualified forwarded require ARGUMENT sites.
//
// A split entry keeps its path and becomes a loader that binds the shared state object to the
// emitted ABI -- `const S = require('<dir>/state');` then
// `S.__module = module; S.__require = require; ...` (tools/split-file/emit-cjs.js:65-66). Every
// statement the split moved out spells the ENTRY's own `require` as `S.__require`, so a moved
// non-literal `require(x)` reads `S.__require(x)`. Such a call IS a dynamic site of the fragment it
// landed in -- the operand names no target, so there is no edge to invent -- but only when the
// actual bindings prove that forwarding ABI. `S` is the emitter's spelling, never the proof: a
// hand-written object method named `__require`, a function-local `S`, a rebound alias and an
// unrelated `Q.__require` are all indistinguishable by text. The proof therefore parses, and
// resolves bindings:
//
//   entry     one program-level `const X = require('<state>')` resolving to the manifest's state
//             file, and one program-level `X.__require = require` whose right side is the entry's
//             own unshadowed lexical `require`; no other write to `X` or to `X.__require`.
//   fragment  one program-level `const X = require('<state>')` resolving to that SAME physical state
//             file, and a call `X.__require(<non-literal>)` whose `X` resolves to that declaration
//             through its real scope chain (no parameter / local / catch binding in between), with
//             no rebinding of `X` and no overwrite of `X.__require`.
//   owner     exactly ONE manifest under lint/split-manifests claims the fragment. No owner, two
//             owners, or an unreadable/malformed manifest proves nothing (fail closed) -- ambiguity
//             must never manufacture a trusted count.
//
// Nothing here is cached. tools/logical-source.js keeps a (root, directory mtime+size) manifest index,
// and rewriting an EXISTING manifest's content does not move its directory, so that index is not an
// ownership oracle; this module reads the manifest files themselves on every call. Input paths are
// read through the caller's `readText`, never remembered between calls, so an entry- or
// ownership-only change moves the counts without a reparse and without a cache bust.
//
// v19 (this task) adds the READ half of the same proof: a fragment that reads its source text through
// the entry's own require spells the specifier relative to the ENTRY
// (`fs.readFileSync(S.__require.resolve('./x.js'), 'utf8')`), which the parser cannot resolve and
// deliberately leaves undeclared. `applyForwardedReadEdges` re-derives that site from the current
// manifest/entry/fragment bytes during graph assembly, resolves it against manifest.entry with the
// CALLER's resolver, and turns ONLY a proved, existing target into a read edge (plus the require edge
// require.resolve always had), removing exactly the occurrence it proved from the graph's undeclared
// list -- never from the cached parse record.
//
// The read proof is deliberately narrower than the dynamic argument-site proof, and the two never
// share a verdict:
//   * the seam resolve must take EXACTLY one literal string argument -- `require.resolve(spec, { paths })`
//     may resolve from another directory, so the shape is unprovable and keeps its ordinary semantics;
//   * the forwarded require OBJECT must not escape anywhere in the family
//     (`Object.defineProperty(X.__require, 'resolve', ...)`, `const R = X.__require; R.resolve = ...`),
//     and its resolve slot must not be overwritten -- an escaped/resolved-over `X.__require` cannot
//     certify that this read means require.resolve;
//   * both are READ-ONLY flags (`readResolveSafe` / an empty `readResolves`): the v18 contract for
//     `X.__require(<non-literal>)` dynamic argument sites and for `entry`/`fragment` rejections is
//     unchanged, so overwriting `X.__require.resolve` alone never silences a dynamic count.
//
// Parser: acorn, resolved exactly like tools/split-file/analyze.js (packages/ctm/node_modules
// first, then the checkout root); `parse` is injectable so a caller that already holds a parser can
// hand it over instead of paying for a second import.

const fs = require('node:fs');
const path = require('node:path');

const MANIFEST_DIR_SEGMENTS = ['lint', 'split-manifests'];
// The canonical state ABI is a CJS .js module. Broader resolution needs an actual tree oracle.

let acornLib = null;
function acorn() {
  if (acornLib) return acornLib;
  try {
    acornLib = require('../node_modules/acorn');
  } catch (_ctm) { /* expected: a checkout without CTM dependencies; try the root copy */
    acornLib = require('acorn');
  }
  return acornLib;
}

// parseSource(source, parse) -> Program | null. The module-then-script retry mirrors
// tools/test-impact-graph.js parseWithFallback: a module-mode failure is not necessarily a real syntax
// error. An unparsable file proves nothing (null), never "no sites".
function parseSource(source, parse) {
  const moduleParse = parse || ((text) => acorn().parse(text, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true, locations: true }));
  try {
    return moduleParse(source);
  } catch (_moduleError) {
    try {
      const scriptParse = parse || ((text) => acorn().parse(text, {
        ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true, locations: true, allowReturnOutsideFunction: true,
      }));
      return scriptParse(source);
    } catch (_scriptError) {
      return null;
    }
  }
}

// ------------------------------------------------------------------------------------------------
// One walk: declaration scopes, program-level state imports, alias assignments, and every
// `X.__require(...)` call with the scope it sits in.
// ------------------------------------------------------------------------------------------------

const FUNCTION_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const SCOPE_TYPES = new Set(['BlockStatement', 'ForStatement', 'ForInStatement', 'ForOfStatement', 'CatchClause', 'SwitchStatement', 'StaticBlock']);

function bindingNames(pattern, out = []) {
  if (!pattern || typeof pattern.type !== 'string') return out;
  if (pattern.type === 'Identifier') out.push(pattern.name);
  else if (pattern.type === 'ObjectPattern') for (const property of pattern.properties) bindingNames(property.type === 'RestElement' ? property.argument : property.value, out);
  else if (pattern.type === 'ArrayPattern') for (const element of pattern.elements) bindingNames(element, out);
  else if (pattern.type === 'AssignmentPattern') bindingNames(pattern.left, out);
  else if (pattern.type === 'RestElement') bindingNames(pattern.argument, out);
  return out;
}

function propertyNameOf(member) {
  if (!member || member.type !== 'MemberExpression') return null;
  if (!member.computed && member.property.type === 'Identifier') return member.property.name;
  if (member.computed && member.property.type === 'Literal' && typeof member.property.value === 'string') return member.property.value;
  return null;
}

function lineOf(node) {
  return node && node.loc ? node.loc.start.line : 0;
}

function literalStringOf(node) {
  return node && node.type === 'Literal' && typeof node.value === 'string' ? node.value : null;
}

// The graph's own read-callee forms (tools/test-impact-graph.js isReadFileCallee), deliberately the
// same shape: a bare readFileSync/readFile identifier, or any member whose FINAL property is one.
function isReadCalleeNode(callee) {
  if (!callee) return false;
  if (callee.type === 'Identifier') return callee.name === 'readFileSync' || callee.name === 'readFile';
  return callee.type === 'MemberExpression' && callee.property.type === 'Identifier'
    && (callee.property.name === 'readFileSync' || callee.property.name === 'readFile');
}

// `X.__require.resolve('<literal>')` as the IMMEDIATE argument of a source read: the seam spelling of
// the ENTRY's own `require.resolve` (tools/split-file/rewrite-ops.js rewrites it inside moved code the
// same way it rewrites `require`). A bare `require.resolve(...)` is NOT this seam, and neither is the
// seam anywhere else (an assignment, a nested call, a cache delete): those keep their ordinary
// parse-time semantics, so only the read-argument shape can ever be re-anchored to the entry.
function isForwardedReadResolveArgument(node) {
  if (!node || node.type !== 'CallExpression') return false;
  // Exactly one LITERAL STRING argument: a second argument (`{ paths }`) changes what the resolved
  // path means, so that shape is not this seam and keeps its ordinary parse-time semantics.
  if (node.arguments.length !== 1 || literalStringOf(node.arguments[0]) === null) return false;
  const callee = node.callee;
  if (callee.type !== 'MemberExpression' || callee.computed) return false;
  if (callee.property.type !== 'Identifier' || callee.property.name !== 'resolve') return false;
  const object = callee.object;
  return object.type === 'MemberExpression' && !object.computed && object.object.type === 'Identifier'
    && object.property.type === 'Identifier' && object.property.name === '__require';
}

// The exact spelling walkRequires records an undeclared source read with (its line plus this
// normalized/truncated argument text). Kept byte-identical so an entry-anchored removal can only ever
// consume the site it proved -- never a lookalike occurrence.
function argumentTextOf(source, node) {
  return String(source || '').slice(node.start, node.end).replace(/\s+/g, ' ').slice(0, 120);
}

// v19: how ONE `X.__require` member use relates to the forwarding ABI. For the READ proof only three
// uses are understood: the direct forwarded call `X.__require(...)`, the direct resolve call
// `X.__require.resolve(...)`, and the ENTRY's canonical `X.__require = require` assignment. Anything
// else -- `Object.defineProperty(X.__require, 'resolve', ...)`, `const R = X.__require; R.resolve = ...`,
// a computed access -- lets the resolve slot escape the proof, and an escaped forwarded require object
// proves nothing about a read. `parents` is the AST parent map the walk below fills in.
function isUnknownPropertyAccess(node) {
  return node.computed && node.property.type !== 'Literal';
}

function forwardedRequireUseAccepted(node, parents) {
  // An unknown state key can name __require; every such use must remain outside the read proof.
  if (isUnknownPropertyAccess(node)) return false;
  const parent = parents.get(node);
  if (!parent) return false;
  if (parent.type === 'CallExpression' && parent.callee === node) return true;
  if (parent.type === 'MemberExpression' && parent.object === node && propertyNameOf(parent) === 'resolve') {
    const grand = parents.get(parent);
    return Boolean(grand && grand.type === 'CallExpression' && grand.callee === parent);
  }
  return parent.type === 'AssignmentExpression' && parent.left === node && parent.operator === '='
    && parent.right.type === 'Identifier' && parent.right.name === 'require';
}

function analyse(ast, source = '') {
  const root = { parent: null, type: 'function', names: new Set() };
  const stateImports = [], aliasWrites = [], writes = [], calls = [], escapes = [], requires = [];
  const readSeams = [], forwardedMemberWrites = [], resolveCalls = [];
  const parents = new WeakMap(), forwardedRequireUses = [];
  let opaque = false;
  const mutationTargets = (pattern) => {
    if (!pattern) return [];
    if (pattern.type === 'Identifier' || pattern.type === 'MemberExpression') return [pattern];
    if (pattern.type === 'ArrayPattern') return pattern.elements.flatMap(mutationTargets);
    if (pattern.type === 'ObjectPattern') return pattern.properties.flatMap((property) =>
      mutationTargets(property.type === 'RestElement' ? property.argument : property.value));
    if (pattern.type === 'AssignmentPattern') return mutationTargets(pattern.left);
    if (pattern.type === 'RestElement') return mutationTargets(pattern.argument);
    return [];
  };
  const programStatements = new Set(ast.body);
  const programExpressions = new Set(ast.body.filter((node) => node.type === 'ExpressionStatement').map((node) => node.expression));
  const bindingIdentifiers = new WeakSet();
  const markPattern = (pattern) => {
    if (!pattern) return;
    if (pattern.type === 'Identifier') bindingIdentifiers.add(pattern);
    else if (pattern.type === 'ObjectPattern') for (const property of pattern.properties) markPattern(property.type === 'RestElement' ? property.argument : property.value);
    else if (pattern.type === 'ArrayPattern') for (const item of pattern.elements) markPattern(item);
    else if (pattern.type === 'AssignmentPattern') markPattern(pattern.left);
    else if (pattern.type === 'RestElement') markPattern(pattern.argument);
  };
  const declare = (scope, pattern) => {
    markPattern(pattern);
    for (const name of bindingNames(pattern)) scope.names.add(name);
  };
  const functionScope = (scope) => {
    while (scope.parent && scope.type !== 'function') scope = scope.parent;
    return scope;
  };
  const walk = (node, scope, parent = null, key = null) => {
    if (!node || typeof node.type !== 'string') return;
    if (parent) parents.set(node, parent);
    let current = scope;
    if (FUNCTION_TYPES.has(node.type)) {
      if (node.type === 'FunctionDeclaration' && node.id) declare(scope, node.id);
      current = { parent: scope, type: 'function', names: new Set() };
      for (const param of node.params) declare(current, param);
      if (node.type === 'FunctionExpression' && node.id) declare(current, node.id);
    } else if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') {
      if (node.type === 'ClassDeclaration' && node.id) declare(scope, node.id);
      current = { parent: scope, type: 'block', names: new Set() };
      if (node.id) declare(current, node.id);
    } else if (SCOPE_TYPES.has(node.type)) {
      current = { parent: scope, type: 'block', names: new Set() };
      if (node.type === 'CatchClause') declare(current, node.param);
    }
    if (node.type === 'VariableDeclaration') {
      for (const declarator of node.declarations) {
        declare(node.kind === 'var' ? functionScope(current) : current, declarator.id);
        const init = declarator.init;
        if (programStatements.has(node) && node.kind === 'const' && declarator.id.type === 'Identifier' && init
          && init.type === 'CallExpression' && init.callee.type === 'Identifier' && init.callee.name === 'require'
          && init.arguments.length === 1 && init.arguments[0].type === 'Literal' && typeof init.arguments[0].value === 'string') {
          stateImports.push({ name: declarator.id.name, spec: init.arguments[0].value, init, line: lineOf(node) });
        }
      }
    }
    if (node.type === 'WithStatement' || node.type === 'CallExpression'
      && node.callee.type === 'Identifier' && node.callee.name === 'eval') opaque = true;
    const mutation = node.type === 'AssignmentExpression' ? node.left
      : node.type === 'UpdateExpression' || node.type === 'UnaryExpression' && node.operator === 'delete' ? node.argument : null;
    for (const target of mutationTargets(mutation)) {
      if (target.type === 'Identifier') writes.push({ name: target.name, property: null, kind: 'binding', scope: current, line: lineOf(node) });
      else if (target.type === 'MemberExpression' && target.object.type === 'Identifier') {
        const property = propertyNameOf(target);
        writes.push({ name: target.object.name, property, kind: 'property', scope: current, line: lineOf(node) });
        if (programExpressions.has(node) && property === '__require' && node.type === 'AssignmentExpression' && node.operator === '=') {
          aliasWrites.push({ name: target.object.name, rhs: node.right, line: lineOf(node) });
        }
      } else if (target.type === 'MemberExpression' && target.object.type === 'MemberExpression'
        && propertyNameOf(target.object) === '__require' && target.object.object.type === 'Identifier'
        && (propertyNameOf(target) === 'resolve' || propertyNameOf(target) === null)) {
        // v19: a direct (`X.__require.resolve = f`) or computed (`X.__require[k] = v`) overwrite of the
        // forwarded require's resolve slot, anywhere in the family. Recorded, never trusted.
        forwardedMemberWrites.push({ name: target.object.object.name, scope: current, line: lineOf(node) });
      }
    }
    if (node.type === 'CallExpression') {
      const callee = node.callee;
      if (callee.type === 'Identifier' && callee.name === 'require') requires.push({ node, scope: current });
      if (callee.type === 'MemberExpression' && !callee.computed && propertyNameOf(callee) === '__require') {
        const first = node.arguments[0];
        calls.push({ line: lineOf(node), object: callee.object.type === 'Identifier' ? callee.object.name : null,
          nonLiteral: Boolean(first) && !(first.type === 'Literal' && typeof first.value === 'string'), scope: current });
      }
      if (callee.type === 'MemberExpression' && !callee.computed && !callee.optional && !node.optional
        && propertyNameOf(callee) === 'resolve' && callee.object.type === 'MemberExpression'
        && !callee.object.computed && !callee.object.optional && propertyNameOf(callee.object) === '__require'
        && node.arguments.length === 1 && node.arguments[0].type !== 'SpreadElement') {
        resolveCalls.push({ line: lineOf(node), object: callee.object.object.type === 'Identifier'
          ? callee.object.object.name : null, argument: node.arguments[0], scope: current });
      }
      // v19: the read-argument seam resolve -- the only spelling this module re-anchors to the entry.
      if (isReadCalleeNode(callee) && isForwardedReadResolveArgument(node.arguments[0])) {
        const seam = node.arguments[0];
        readSeams.push({ line: lineOf(seam), object: seam.callee.object.object.name, spec: literalStringOf(seam.arguments[0]),
          text: argumentTextOf(source, seam), scope: current });
      }
    }
    if (node.type === 'Identifier' && !bindingIdentifiers.has(node) && parent) {
      const memberUse = parent.type === 'MemberExpression' && (parent.object === node || parent.property === node && !parent.computed);
      const propertyKey = (parent.type === 'Property' || parent.type === 'MethodDefinition') && key === 'key' && !parent.computed;
      const bindingWrite = parent.type === 'AssignmentExpression' && parent.left === node
        || parent.type === 'UpdateExpression' && parent.argument === node;
      const label = ['LabeledStatement', 'BreakStatement', 'ContinueStatement'].includes(parent.type);
      if (!memberUse && !propertyKey && !bindingWrite && !label) escapes.push({ name: node.name, scope: current, node, parent });
    }
    // v19: every `X.__require` member use, classified after the walk against its real scope.
    if (node.type === 'MemberExpression' && node.object.type === 'Identifier' && (propertyNameOf(node) === '__require' || isUnknownPropertyAccess(node))) {
      forwardedRequireUses.push({ name: node.object.name, scope: current, node, line: lineOf(node) });
    }
    for (const childKey of Object.keys(node)) {
      const value = node[childKey];
      if (Array.isArray(value)) { for (const child of value) if (child && typeof child.type === 'string') walk(child, current, node, childKey); }
      else if (value && typeof value.type === 'string') walk(value, current, node, childKey);
    }
  };
  walk(ast, root);
  const forwardedRequireEscapes = forwardedRequireUses
    .filter((use) => !forwardedRequireUseAccepted(use.node, parents))
    .map((use) => ({ name: use.name, scope: use.scope, line: use.line }));
  return { root, stateImports, aliasWrites, writes, calls, escapes, requires, readSeams, resolveCalls, forwardedMemberWrites,
    forwardedRequireEscapes, opaque };
}

// The innermost scope holding `name`, or null when nothing in this file declares it (a module global
// such as `require` -- exactly what an entry's `S.__require = require` depends on).
function declaringScope(scope, name) {
  for (let current = scope; current; current = current.parent) if (current.names.has(name)) return current;
  return null;
}

function resolveSpecifier(spec, directory) {
  if (typeof spec !== 'string' || !spec.startsWith('.')) return null;
  return path.posix.normalize(path.posix.join(directory, spec));
}

// ------------------------------------------------------------------------------------------------
// The proof
// ------------------------------------------------------------------------------------------------

// proveForwardedSites({ entrySource, fragmentSource, state, entryDir, fragmentDir, parse }) ->
//   { entry: reason|null, fragment: reason|null, qualified: number[], rejected: [{ line, reason }] }
// A caller must supply resolveState(specifier, directory) over its actual tree snapshot.
// Source spellings alone cannot establish physical CommonJS module identity.
// `state` is the manifest's state path (repo-relative posix); `entryDir`/`fragmentDir` are the
// directories the two files' relative specifiers resolve against. A non-null `entry`/`fragment`
// rejects the whole file, so no call inside it can be counted.
function proveForwardedSites(options = {}) {
  const { entrySource, fragmentSource, state, parse } = options;
  const entryDir = options.entryDir || '';
  const fragmentDir = options.fragmentDir || '';
  const reject = (reason) => ({ entry: reason, fragment: reason, qualified: [], resolveArguments: [], readResolves: [], readResolveSafe: false, rejected: [] });

  const entryAst = typeof entrySource === 'string' ? parseSource(entrySource, parse) : null;
  const fragmentAst = typeof fragmentSource === 'string' ? parseSource(fragmentSource, parse) : null;
  if (!entryAst || !fragmentAst) return reject('parse-error');
  if (typeof state !== 'string' || !state) return reject('no-state-object');
  if (typeof options.resolveState !== 'function') return reject('no-physical-state-resolver');

  // --- entry: it assigns its OWN lexical require into the state slot -----------------------------
  const entry = analyse(entryAst, entrySource);
  if (entry.opaque) return reject('opaque-entry-scope');
  const entryImports = entry.stateImports.filter((row) => options.resolveState(row.spec, entryDir) === state);
  if (entryImports.length !== 1) return reject(entryImports.length ? 'ambiguous-state-import' : 'no-state-import');
  const stateName = entryImports[0].name;
  const alias = entry.aliasWrites.filter((row) => row.name === stateName);
  if (alias.length !== 1) return reject(alias.length ? 'ambiguous-require-binding' : 'no-require-binding');
  if (alias[0].rhs.type !== 'Identifier' || alias[0].rhs.name !== 'require') return reject('require-not-lexical');
  // v19 (read half only): an overwritten resolve slot or an escaped forwarded require object in the
  // ENTRY makes the read unprovable -- a flag, never a rejection, so the v18 dynamic argument-site
  // verdict for this file is unchanged. Scoped to the program-level alias: a parameter shadowing the
  // same name mutates its own binding, not the entry's.
  const entryReadUnsafe = entry.forwardedMemberWrites.some((row) => row.name === stateName && declaringScope(row.scope, stateName) === entry.root)
    || entry.forwardedRequireEscapes.some((row) => row.name === stateName && declaringScope(row.scope, stateName) === entry.root);
  if (declaringScope(entry.root, 'require') !== null) return reject('require-shadowed');
  if (entry.writes.some((row) => row.name === 'require' && declaringScope(row.scope, 'require') === null)) return reject('require-rebound');
  if (entry.escapes.some((row) => row.name === stateName && declaringScope(row.scope, stateName) === entry.root)) return reject('entry-state-escapes');
  if (entry.writes.some((row) => row.name === stateName && row.kind !== 'property' && declaringScope(row.scope, stateName) === entry.root)) return reject('entry-state-rebound');
  if (entry.writes.filter((row) => row.name === stateName && row.property === '__require' && declaringScope(row.scope, stateName) === entry.root).length !== 1) return reject('entry-slot-overwritten');
  if (entry.writes.some((row) => row.name === stateName && row.kind === 'property' && row.property === null && declaringScope(row.scope, stateName) === entry.root)) return reject('unknown-slot-write');

  // --- fragment: it imports THAT state object and calls the alias unshadowed ---------------------
  const fragment = analyse(fragmentAst, fragmentSource);
  if (fragment.opaque) return reject('opaque-fragment-scope');
  const fragmentImports = fragment.stateImports.filter((row) => options.resolveState(row.spec, fragmentDir) === state);
  if (fragmentImports.length !== 1) return reject(fragmentImports.length ? 'ambiguous-state-import' : 'no-state-import');
  const aliasName = fragmentImports[0].name;
  // v19 (read half only): same flag for the fragment -- see the entry note above.
  const fragmentReadUnsafe = fragment.forwardedMemberWrites.some((row) => row.name === aliasName && declaringScope(row.scope, aliasName) === fragment.root)
    || fragment.forwardedRequireEscapes.some((row) => row.name === aliasName && declaringScope(row.scope, aliasName) === fragment.root);
  if (fragment.writes.some((row) => row.name === aliasName && row.kind !== 'property' && declaringScope(row.scope, aliasName) === fragment.root)) return reject('state-rebound');
  if (fragment.writes.some((row) => row.name === aliasName && row.kind === 'property' && (row.property === '__require' || row.property === null) && declaringScope(row.scope, aliasName) === fragment.root)) return reject('slot-overwritten');
  if (declaringScope(fragment.root, 'require') !== null) return reject('require-shadowed');
  if (fragment.writes.some((row) => row.name === 'require' && declaringScope(row.scope, 'require') === null)) return reject('require-rebound');
  if (fragment.escapes.some((row) => row.name === aliasName && declaringScope(row.scope, aliasName) === fragment.root)) return reject('state-escapes');

  const qualified = [];
  const rejected = [];
  for (const call of fragment.calls) {
    // A literal operand is the pre-existing literal-require spelling; `require.resolve`, `.call` and
    // `.apply` are members OF the alias, never the alias itself.
    if (!call.nonLiteral) continue;
    if (call.object === null) { rejected.push({ line: call.line, reason: 'non-identifier-object' }); continue; }
    if (call.object !== aliasName || declaringScope(call.scope, call.object) !== fragment.root) {
      rejected.push({ line: call.line, reason: 'shadowed-binding' });
      continue;
    }
    qualified.push(call.line);
  }
  // v19: the read-argument seam resolves, qualified by the SAME alias/scope rule. Their specifier is
  // relative to the ENTRY, so this module only reports it -- the caller (which owns the tree and the
  // resolver) turns a qualified site into the entry-anchored edge. Never a target invented here.
  const readResolves = [];
  for (const seam of fragment.readSeams) {
    if (seam.object === null) { rejected.push({ line: seam.line, reason: 'non-identifier-object' }); continue; }
    if (seam.object !== aliasName || declaringScope(seam.scope, seam.object) !== fragment.root) {
      rejected.push({ line: seam.line, reason: 'shadowed-binding' });
      continue;
    }
    if (seam.spec === null) { rejected.push({ line: seam.line, reason: 'non-literal-read-resolve' }); continue; }
    readResolves.push({ line: seam.line, text: seam.text, spec: seam.spec });
  }
  const readResolveSafe = !entryReadUnsafe && !fragmentReadUnsafe;
  // Resolution-only operands already contribute to the graph's raw dynamic count. Report their
  // holder separately: never add them to qualified (which would count them a second time), and
  // never turn an unknown target into a read edge. Reuse the graph's existing operand classifier.
  const resolveArguments = [];
  const nativeRequireEscapes = entry.escapes.some(row => row.name === 'require'
    && declaringScope(row.scope, 'require') === null && row.node !== alias[0].rhs
    && !(row.parent.type === 'CallExpression' && row.parent.callee === row.node)
    && !(row.parent.type === 'UnaryExpression' && row.parent.operator === 'typeof'));
  if (readResolveSafe && !nativeRequireEscapes) for (const call of fragment.resolveCalls) {
    if (call.object !== aliasName || declaringScope(call.scope, call.object) !== fragment.root) continue;
    const first = call.argument;
    if (first.type === 'Literal' && typeof first.value === 'string') continue;
    if (!Number.isInteger(first.start) || !Number.isInteger(first.end)
      || first.start < 0 || first.end > fragmentSource.length || first.end <= first.start) continue;
    const { parseFile } = require('./test-impact-graph');
    const record = parseFile('bin/forwarded-resolve-probe.js', `require.resolve((${fragmentSource.slice(first.start, first.end)}));`);
    if (record.scanError || record.dynamicCount) resolveArguments.push(call.line);
  }
  return { entry: null, fragment: null, qualified, resolveArguments,
    readResolves: readResolveSafe ? readResolves : [], readResolveSafe, rejected };
}

// plainRequireArgumentSites(source, parse) -> number[]: the pre-existing dynamic-count spelling, a
// bare non-literal `require(x)` call whose `require` is the module global (never a local binding).
// Kept beside the proof so the splitter's holder derivation and the graph's dynamic counts agree by
// construction instead of by two regexes that drifted apart.
function plainRequireArgumentSites(source, parse) {
  const ast = parseSource(source, parse);
  if (!ast) return [];
  const parsed = analyse(ast);
  if (parsed.opaque) return [];
  if (parsed.writes.some((row) => row.name === 'require' && declaringScope(row.scope, 'require') === null)) return [];
  return parsed.requires.filter(({ node, scope }) => {
    const first = node.arguments[0];
    if (!first || first.type === 'Literal' && typeof first.value === 'string' || declaringScope(scope, 'require') !== null) return false;
    // Reuse the graph's existing classification; do not invent a second path evaluator.
    // Extra parentheses preserve a SequenceExpression instead of turning it into arguments.
    if (!Number.isInteger(first.start) || !Number.isInteger(first.end)) return true;
    const { parseFile } = require('./test-impact-graph');
    const record = parseFile('bin/forwarded-argument-probe.js', `require((${source.slice(first.start, first.end)}));`);
    return Boolean(record.scanError || record.dynamicCount);
  }).map(({ node }) => lineOf(node));
}

// ------------------------------------------------------------------------------------------------
// Ownership
// ------------------------------------------------------------------------------------------------

function readTextIn(root, rel, readText, fsImpl = fs) {
  if (typeof readText === 'function') {
    try { return readText(rel); } catch (_unreadable) { return null; }
  }
  try {
    return fsImpl.readFileSync(path.join(root, rel), 'utf8');
  } catch (_missing) {
    return null; // a manifest can name a file this tree does not hold (partial apply)
  }
}

// Trust only the emitted CJS state/loader shape. This is deliberately narrower than a
// JavaScript alias evaluator: opaque state escapes, computed writes and accessor exports
// prove nothing. Check the entire owned family, not only the candidate's bytes.
function safeRel(rel) {
  return typeof rel === 'string' && rel.length > 0 && !rel.includes(String.fromCharCode(92))
    && !rel.includes(String.fromCharCode(0)) && !path.posix.isAbsolute(rel)
    && !rel.startsWith('../') && path.posix.normalize(rel) === rel;
}
function canonicalManifest(manifest) {
  return manifest && manifest.version === 1 && manifest.kind === 'node-test-shared'
    && safeRel(manifest.entry) && safeRel(manifest.state) && manifest.state.endsWith('.js')
    && Array.isArray(manifest.files) && manifest.files.length >= 2
    && manifest.files.every(safeRel) && new Set(manifest.files).size === manifest.files.length
    && manifest.files.includes(manifest.entry) && manifest.files.includes(manifest.state);
}
function ownedFamily({ root, manifest, readText, parse, fsImpl = fs }) {
  if (!canonicalManifest(manifest)) return null;
  const sources = new Map(), analyses = new Map();
  for (const rel of manifest.files) {
    const source = readTextIn(root, rel, readText, fsImpl);
    if (typeof source !== 'string') return null;
    const ast = parseSource(source, parse);
    if (!ast) return null;
    sources.set(rel, source);
    const parsed = analyse(ast, source);
    if (parsed.opaque) return null;
    analyses.set(rel, { ast, ...parsed });
  }
  const stateBody = analyses.get(manifest.state).ast.body.filter((node) => !node.directive);
  if (stateBody.length !== 1 || stateBody[0].type !== 'ExpressionStatement') return null;
  const assignment = stateBody[0].expression;
  if (assignment.type !== 'AssignmentExpression' || assignment.operator !== '='
    || propertyNameOf(assignment.left) !== 'exports' || assignment.left.object.type !== 'Identifier'
    || assignment.left.object.name !== 'module') return null;
  const rhs = assignment.right;
  if (rhs.type !== 'CallExpression' || propertyNameOf(rhs.callee) !== 'create'
    || rhs.callee.object.type !== 'Identifier' || rhs.callee.object.name !== 'Object'
    || rhs.arguments.length !== 1 || rhs.arguments[0].type !== 'Literal' || rhs.arguments[0].value !== null) return null;
  const resolveState = (spec, directory) => {
    const base = resolveSpecifier(spec, directory);
    if (!safeRel(base)) return null;
    // Node checks the exact file BEFORE .js/.json/.node. No suffix-equivalence guess.
    for (const candidate of [base, `${base}.js`, `${base}.json`, `${base}.node`]) {
      const source = sources.has(candidate) ? sources.get(candidate) : readTextIn(root, candidate, readText, fsImpl);
      if (source !== null && source !== undefined) return candidate;
    }
    return null; // canonical state imports never use package/directory resolution
  };
  const entry = analyses.get(manifest.entry);
  const imports = new Set();
  for (const { node, scope } of entry.requires) {
    if (declaringScope(scope, 'require') !== null || node.arguments.length !== 1
      || node.arguments[0].type !== 'Literal' || typeof node.arguments[0].value !== 'string') return null;
    const target = resolveState(node.arguments[0].value, path.posix.dirname(manifest.entry));
    if (!target || !sources.has(target)) return null;
    imports.add(target);
  }
  if (imports.size !== manifest.files.length - 1
    || manifest.files.some((rel) => rel !== manifest.entry && !imports.has(rel))) return null;
  // v19: the READ flag of the whole family. A resolve-slot overwrite or a forwarded require escape in
  // ANY file of the family (a sibling fragment included) leaves readResolveSafe false; it never makes
  // ownedFamily return null, because the dynamic argument-site proof keeps its exact v18 verdict.
  let readResolveSafe = true;
  for (const [rel, parsed] of analyses) {
    if (rel === manifest.state) continue;
    const aliases = parsed.stateImports.filter((row) => resolveState(row.spec, path.posix.dirname(rel)) === manifest.state);
    for (const { node } of parsed.requires) {
      const specifier = node.arguments.length === 1 && node.arguments[0].type === 'Literal' ? node.arguments[0].value : null;
      if (typeof specifier === 'string' && resolveState(specifier, path.posix.dirname(rel)) === manifest.state
        && !aliases.some((alias) => alias.init === node)) return null;
    }

    for (const { name } of aliases) {
      if (parsed.escapes.some((row) => row.name === name && declaringScope(row.scope, name) === parsed.root)) return null;
      // v19: no file of the family may overwrite the forwarded require's resolve slot, nor let the
      // forwarded require object itself escape, so a lazily installed `X.__require.resolve` (or an
      // alias of `X.__require`) cannot make a read edge mean something other than require.resolve.
      if (parsed.forwardedMemberWrites.some((row) => row.name === name && declaringScope(row.scope, name) === parsed.root)
        || parsed.forwardedRequireEscapes.some((row) => row.name === name && declaringScope(row.scope, name) === parsed.root)) readResolveSafe = false;
      const writes = parsed.writes.filter((row) => row.name === name && row.kind === 'property'
        && declaringScope(row.scope, name) === parsed.root && (row.property === '__require' || row.property === null));
      if (rel === manifest.entry) {
        if (writes.length !== 1 || writes[0].property !== '__require') return null;
      } else if (writes.length) return null;
    }
  }
  return { sources, resolveState, readResolveSafe };
}

// manifestOwnership({ root, fsImpl }) -> { manifests, claimants }
//   manifests  Map<entryRel, manifest>
//   claimants  Map<fileRel, entryRel[]> -- EVERY manifest that lists the file, so the caller can
//              tell "one owner" from "ambiguity" instead of being handed a winner.
// Manifests are read FRESH here (never through a directory-stamp index) so a content-only rewrite of
// an existing manifest is seen immediately; an unparsable or shape-broken manifest claims nothing.
function manifestOwnership({ root, fsImpl = fs } = {}) {
  const manifests = new Map();
  const claimants = new Map();
  let malformed = false;
  let names = [];
  try {
    names = fsImpl.readdirSync(path.join(root, ...MANIFEST_DIR_SEGMENTS)).filter((name) => name.endsWith('.json')).sort();
  } catch (_missing) {
    return { manifests, claimants }; // expected: a tree that was never split claims nothing
  }
  for (const name of names) {
    let parsed = null;
    try {
      parsed = JSON.parse(fsImpl.readFileSync(path.join(root, ...MANIFEST_DIR_SEGMENTS, name), 'utf8'));
    } catch (_unreadable) {
      malformed = true;
      continue; // unknown ownership cannot certify uniqueness
    }
    if (!parsed || typeof parsed.entry !== 'string' || !Array.isArray(parsed.files)) continue;
    manifests.set(parsed.entry, parsed);
    for (const file of parsed.files) {
      if (typeof file !== 'string') continue;
      if (!claimants.has(file)) claimants.set(file, []);
      claimants.get(file).push(parsed.entry);
    }
  }
  return { manifests, claimants, malformed };
}

// qualifiedForwardedCounts({ root, candidates, readText, parse, fsImpl }) -> Map<fileRel, number>
// `candidates` is the set of repo-relative files whose parse recorded at least one syntactic
// `X.__require(<non-literal>)` call. Each is proved against its CURRENT manifest, entry and fragment
// bytes; only a proved file is counted, and the count is its number of proved calls.
function qualifiedForwardedCounts({ root, candidates, rawCounts, readText, parse, fsImpl = fs } = {}) {
  const counts = new Map();
  const rels = [...(candidates || [])];
  if (!rels.length) return counts;
  const { manifests, claimants, malformed } = manifestOwnership({ root, fsImpl });
  if (malformed) return counts;
  const families = new Map();
  for (const rel of rels) {
    const owners = claimants.get(rel) || [];
    if (owners.length !== 1) continue; // no owner / ambiguous owner -> fail closed
    const manifest = manifests.get(owners[0]);
    if (!manifest || typeof manifest.state !== 'string' || manifest.entry === rel || manifest.state === rel) continue;
    // A cjs split (server.js, lib/lead-model-switch.js): its emitted fragment's
    // `S.__require(expr)` IS the entry's require, owned by exactly one manifest -- the raw count stands.
    // Only the node-test-shared layout needs the alias proof below.
    if (manifest.kind === 'cjs') { if (rawCounts && rawCounts.get(rel) > 0) counts.set(rel, rawCounts.get(rel)); continue; }
    if (!families.has(manifest.entry)) families.set(manifest.entry, ownedFamily({ root, manifest, readText, parse, fsImpl }));
    const family = families.get(manifest.entry);
    if (!family) continue;
    const proof = proveForwardedSites({
      entrySource: family.sources.get(manifest.entry),
      fragmentSource: family.sources.get(rel),
      resolveState: family.resolveState,
      state: manifest.state,
      entryDir: path.posix.dirname(manifest.entry),
      fragmentDir: path.posix.dirname(rel),
      parse,
    });
    if (proof.entry || proof.fragment || !proof.qualified.length) continue;
    counts.set(rel, proof.qualified.length);
  }
  return counts;
}

// addGraphEdge(forward, backward, fromRel, toRel): the graph's own insert shape for one edge, used
// identically for the read pair (readEdges/readReverse) and the require pair (edges/reverse).
function addGraphEdge(forward, backward, fromRel, toRel) {
  if (!forward.has(fromRel)) forward.set(fromRel, new Set());
  forward.get(fromRel).add(toRel);
  if (!backward.has(toRel)) backward.set(toRel, new Set());
  backward.get(toRel).add(fromRel);
}

// applyForwardedReadEdges({ root, files, records, graph, resolveSpecifier, roots, readText, parse, fsImpl }) -> graph
//
// The v19 read half of the same proof, run during assembly AFTER the ordinary maps exist. A fragment
// that reads its source text through the ENTRY's own require spells the specifier relative to the
// ENTRY (`fs.readFileSync(S.__require.resolve('./x.js'), 'utf8')`), which is not where the
// statement landed: tools/test-impact-graph.js walkRequires suppresses that fragment-relative spec edge
// and keeps the read undeclared. Only a site THIS function proves may become an edge, and the
// literal is always resolved relative to manifest.entry through the CALLER's own resolver -- never
// relative to the fragment -- so the resolved physical target lands in graph.readEdges/readReverse
// (the terminal read pair) and in graph.edges/reverse (require.resolve's existing import semantics).
//
// Removal is exact and multiplicity-aware: a cached record's raw undeclared read is the INPUT, its
// array is never mutated (a copy is written back) and exactly ONE occurrence per proved site is
// consumed, so an identical spelling that is shadowed on the same line stays visible. Everything --
// manifest, entry and fragment bytes -- is read FRESH on every call, so an ownership- or entry-only
// change is re-evaluated even over a cached parse record. Fail closed everywhere else: no owner, an
// ambiguous or malformed owner, a broken family/state/slot binding, an unproved alias, a
// non-relative, missing or escaping target -- the site stays undeclared and no target is invented.
function applyForwardedReadEdges(options = {}) {
  const { root, files, records, graph, resolveSpecifier, roots } = options;
  const fsImpl = options.fsImpl || fs;
  if (!graph || !root || !Array.isArray(files) || !records || typeof resolveSpecifier !== 'function') return graph;
  // A candidate is a file whose RAW parse recorded an undeclared source read spelling the forwarded
  // member at all. This is only a cheap pre-filter (a family proof parses every file of the split) and
  // cannot narrow the proof: the recorded text is a slice of the read argument itself, so any
  // `X.__require.resolve(...)` site that this function could ever prove is in the set by construction.
  const candidates = files.filter((file) => (records[file.relPath]?.undeclaredSourceReads || [])
    .some((site) => String(site.text).includes('__require')))
    .map((file) => file.relPath);
  if (!candidates.length) return graph;
  const { manifests, claimants, malformed } = manifestOwnership({ root, fsImpl });
  if (malformed || !manifests.size) return graph;
  const entryAnchor = (entryRel, spec) => {
    const resolved = resolveSpecifier(path.join(root, entryRel), spec, root, roots);
    if (typeof resolved !== 'string') return null;
    const rel = path.relative(root, resolved).split(path.sep).join('/');
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : null;
  };
  const families = new Map();
  for (const rel of candidates) {
    const owners = claimants.get(rel) || [];
    if (owners.length !== 1) continue; // no owner / ambiguous owner -> fail closed
    const manifest = manifests.get(owners[0]);
    if (!manifest || manifest.entry === rel || manifest.state === rel) continue;
    if (!families.has(manifest.entry)) families.set(manifest.entry, ownedFamily({ root, manifest, readText: options.readText, parse: options.parse, fsImpl }));
    const family = families.get(manifest.entry);
    if (!family) continue;
    // v19: the family-level READ flag gates every read edge of the family; the dynamic proof elsewhere
    // is untouched by it.
    if (!family.readResolveSafe) continue;
    if (typeof family.sources.get(rel) !== 'string') continue;
    const proof = proveForwardedSites({
      entrySource: family.sources.get(manifest.entry),
      fragmentSource: family.sources.get(rel),
      resolveState: family.resolveState,
      state: manifest.state,
      entryDir: path.posix.dirname(manifest.entry),
      fragmentDir: path.posix.dirname(rel),
      parse: options.parse,
    });
    if (proof.entry || proof.fragment || !proof.readResolveSafe || !proof.readResolves.length) continue;
    const raw = records[rel].undeclaredSourceReads || [];
    const remaining = [...raw]; // the cached record's own array is never mutated
    let applied = false;
    for (const seam of proof.readResolves) {
      if (!seam.spec.startsWith('.')) continue; // only a RELATIVE specifier is entry-anchored
      const targetRel = entryAnchor(manifest.entry, seam.spec);
      if (!targetRel || targetRel === rel) continue; // missing / escaping / self target -> still undeclared
      const index = remaining.findIndex((site) => site.line === seam.line && site.text === seam.text);
      if (index < 0) continue; // this occurrence was never recorded as an undeclared source read
      remaining.splice(index, 1); // exactly ONE occurrence: an identical shadowed spelling stays visible
      addGraphEdge(graph.readEdges, graph.readReverse, rel, targetRel);
      addGraphEdge(graph.edges, graph.reverse, rel, targetRel);
      applied = true;
    }
    if (!applied) continue;
    if (remaining.length) graph.undeclaredSourceReads.set(rel, remaining);
    else graph.undeclaredSourceReads.delete(rel);
  }
  return graph;
}

// forwardedHolders({ entry, manifest, readText, parse }) -> string[]
// The ledger-side view of the same proof: the emitted files of ONE split that hold a non-literal
// require argument site -- either the forwarded alias (proved as above) or the plain `require(x)`
// spelling. The entry and the state object are never holders.
function forwardedHolders({ entry, manifest, readText, parse } = {}) {
  if (!canonicalManifest(manifest) || manifest.entry !== entry) return [];
  const entrySource = readTextIn(null, entry, readText);
  const family = ownedFamily({ manifest, readText, parse });
  const holders = [];
  for (const rel of manifest.files) {
    if (typeof rel !== 'string' || rel === entry || rel === manifest.state) continue;
    const fragmentSource = readTextIn(null, rel, readText);
    if (typeof fragmentSource !== 'string') continue;
    const proof = family ? proveForwardedSites({
      entrySource, fragmentSource, state: manifest.state, parse, resolveState: family.resolveState,
      entryDir: path.posix.dirname(entry), fragmentDir: path.posix.dirname(rel),
    }) : { entry: 'unproved-family', qualified: [] };
    if ((!proof.entry && (proof.qualified.length || family.readResolveSafe && proof.resolveArguments.length))
      || plainRequireArgumentSites(fragmentSource, parse).length) holders.push(rel);
  }
  return holders;
}

module.exports = {
  MANIFEST_DIR_SEGMENTS,
  parseSource,
  proveForwardedSites,
  isForwardedReadResolveArgument,
  plainRequireArgumentSites,
  manifestOwnership,
  qualifiedForwardedCounts,
  applyForwardedReadEdges,
  forwardedHolders,
};
