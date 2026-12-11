'use strict';

// The ownership inventory's typed-accessor channel for `feature-flag` surfaces.
//
// WHY THIS EXISTS
// `tools/flag-lint.js` answers one narrow, deliberate question: where is a CTM_*/MEMDA_* flag
// read as a raw `process.env.NAME` member? Its answer is the raw-hygiene ratchet, so it must
// stay exactly that. The ownership inventory asks a different question -- which flags does
// production source READ -- and every project now routes those reads
// through the canonical typed accessor (`<project>/lib/env-flags.js`, both thin re-exports of
// `tools/lib-env-flags-core.js`), so a literal `strFlag('CTM_X', '')` is a genuine surface with
// no `process.env` spelling for the raw scan to find. Before this module the inventory saw only
// the raw spelling, so a flag whose only read site is an accessor call (e.g.
// CTM_STATE_SYNC_SURFACE_CONVERGE in packages/ctm/server/parts/58-api-diagnostics.js)
// silently vanished from the census and its registry row became "stale".
//
// ONE BINDING + IDENTITY CONTRACT
// (a) Scope resolution is `tools/test-impact-graph.js#analyzeScopes` -- the graph's public,
//     declaration-based lexical scope pass -- not a second scope interpreter. A name resolves
//     through the nearest scope that DECLARES it, so every declaration form shadows: `var`
//     hoisting, `let`/`const`/`class` (TDZ included: `{ use(); const x = ... }` already declares
//     `x` for the whole block), function declarations, parameters, catch parameters, loop and
//     destructured bindings. A name declared more than once in its scope is ambiguous, never
//     trusted.
// (b) Only a `const` declarator initialized by the canonical module (a holder), by one of its
//     three accessors (a method), or by destructuring a holder/module is bound at all. `let`,
//     `var`, assignments, extraction (`const f = flags.strFlag`), and accessors captured into a
//     parameter default are refused.
// (c) `require('<canonical>')` is trusted only while the loader is unattested: no enclosing scope
//     declares `require` (so `function require(){}`, `var require`, a parameter, a catch binding
//     refuse the reads in that scope) and the file never WRITES `require` (`require = other`,
//     `({ require } = x)`, `require++`, `delete require`) -- a write anywhere refuses every
//     accessor read in that file, because it may precede or follow any of them.
// (d) Every canonical object in a file is ONE identity per resolved module path, because
//     `require()` returns the same singleton: a mutation observed through any alias -- a holder,
//     a second holder, or an inline `require('<canonical>')` expression -- invalidates the
//     inline form AND every equivalent holder/method read in that file, before or after the
//     mutation. A canonical object may appear only as the receiver of one of the three accessor
//     calls or as the source of a destructure; a call to ANY other member of it counts as a
//     mutation (`flags.__defineGetter__('strFlag', ...)`), as does any member write/delete/update,
//     or any use of the object as a value (argument, alias, return, spread, logical operand,
//     export, ...). A plain non-computed member READ is not a mutation.
//
// RECOGNIZED FORMS (each with a literal CTM_*/MEMDA_* name)
//   require('<canonical>').strFlag('CTM_X', '')          inline member call
//   const { strFlag } = require('<canonical>')           destructured
//   const { strFlag: read } = require('<canonical>')     destructured, renamed
//   const flags = require('<canonical>'); flags.strFlag('CTM_X')
//   const flags = require('<canonical>'); const { strFlag } = flags
//
// REFUSALS (fail closed -- an unrecognized form yields no surface, never a guess)
//   * any module that is not one of the two canonical accessor modules: a lookalike directory, a
//     bare package name, an absolute or non-relative specifier, the shared core
//     `tools/lib-env-flags-core.js` (the implementation the two accessors re-export), another
//     `.../env-flags`-suffixed path (`-lookalike`, `.json`, `/index`), or a specifier that
//     lexically escapes the repository root;
//   * any member other than boolFlag/intFlag/strFlag (registerFlag declares a flag, listFlags
//     enumerates them; neither READS one);
//   * a non-literal, concatenated, or template-interpolated name;
//   * a name outside the CTM/MEMDA flag families `tools/flag-lint.js` scans: `strFlag('USER')`,
//     `strFlag('CODEX_THREAD_ID')` and `strFlag('MEMDA_PORT')` read ambient environment
//     variables, and the inventory must not invent a second flag universe for the kind;
//   * every shadowing and identity case in the contract above;
//   * comments, strings and regexes -- this is an AST analysis, never a text match.
//
// FAILURE CONTRACT (an unprovable file must never read as "no surface")
//   * a missing parser (acorn) or a scannable source (`.js`/`.cjs`/`.mjs`) that does not parse
//     raises `AccessorScanError`. Silence there would be indistinguishable from a real absence
//     and could authorize pruning a live registry row.
//   * a source outside that extension set (`.html` and every other shape the inventory carries
//     but this channel does not model) is a documented skip: no surface, no error. Unsupported
//     ES/HTML shapes are not silently widened into new features.
//
// LIMITS (honest gaps, not "safe by absence")
//   * ES `import { strFlag } from './lib/env-flags'` is NOT resolved -- only CommonJS `require`
//     bindings are recognized, so a flag read only through an import is missed.
//   * method extraction (`const f = flags.strFlag`, `flags.strFlag.bind(flags)`) and a parameter
//     default that captures the accessor (`function f(boolFlag = envFlags.boolFlag) { ... }`) are
//     refusals: the extracted value is no longer attested by the module identity proven here.
//   * a call to any non-accessor member of a canonical object is treated as a possible mutation
//     of that module (a method may replace its own properties), so a file that calls, say,
//     `flags.registerFlag(...)` loses its accessor reads for that module. Conservative by design.
//
// Pure: reads source text and the filesystem's identity of two module paths; executes nothing,
// writes nothing, never mutates `process.env`.

const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');

// acorn is resolved exactly like tools/split-file/analyze.js:25-33 and tools/move-only-check.js:25-33
// (installed under packages/ctm, with this checkout's root copy as the fallback).
let acorn = null;
try {
  acorn = require('../node_modules/acorn');
} catch (_ctm) {
  try {
    acorn = require('acorn');
  } catch (_root) {
    acorn = null; // expected: reported as AccessorScanError when a scan actually runs
  }
}

// tools/test-impact-graph.js#analyzeScopes is the graph's public lexical-scope pass (declared at
// line 599, exported at 1765). It is required LAZILY so a tree without the graph module still
// loads this one; a scan that then needs it fails loudly rather than silently reporting nothing.
let scopesOf = null;
function scopeAnalyzer() {
  if (!scopesOf) ({ analyzeScopes: scopesOf } = require('./test-impact-graph'));
  return scopesOf;
}

// Exactly the canonical accessor's READ surface (tools/lib-env-flags-core.js).
const ACCESSOR_METHODS = Object.freeze(['boolFlag', 'intFlag', 'strFlag']);
const ACCESSOR_METHOD_SET = new Set(ACCESSOR_METHODS);
// The flag families tools/flag-lint.js scans (its DEFAULT_PATTERNS alternation), spelled the same
// way: the inventory's feature-flag universe is that family set.
const FLAG_NAME_PATTERN = /^(?:CTM|MEMDA)[A-Z0-9_]*$/;
const SCANNABLE_EXTENSIONS = new Set(['.js', '.cjs', '.mjs']);
const ACCESSOR_MODULE_SUFFIX = 'lib/env-flags.js';
// This checkout's spellings. A tree that carries a root manifest resolves its own through
// tools/lib-repo-layout.js; these are the fallback directory names.
const DEFAULT_PROJECT_DIRS = Object.freeze({ ctm: 'packages/ctm', 'memda': 'memda' });

// An unprovable scan is an error, never an empty result: an empty result is exactly what a
// genuinely accessor-free file looks like, and the registry's prune path reads it as "row dead".
class AccessorScanError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AccessorScanError';
    this.code = 'ACCESSOR_SCAN_UNPROVEN';
  }
}

function normalizeRelative(relativePath) {
  const rel = String(relativePath == null ? '' : relativePath).replace(/\\/g, '/');
  if (!rel || path.posix.isAbsolute(rel)) return null;
  const normalized = path.posix.normalize(rel);
  if (normalized === '..' || normalized.startsWith('../')) return null;
  return normalized;
}

// The canonical accessor modules of `repoRoot`, as posix-relative paths, derived from the tree's
// own layout when it can be read. A tree that carries no project directory for a project simply
// has no canonical accessor for it (and its physical proof below fails closed).
function canonicalAccessorModules(repoRoot = REPO_ROOT) {
  let dirs = DEFAULT_PROJECT_DIRS;
  if (repoRoot != null) {
    try {
      const layout = require('./lib-repo-layout').projectDirs(repoRoot);
      if (layout && (layout.ctm || layout['memda'])) dirs = { ctm: layout.ctm, 'memda': layout['memda'] };
    } catch (_noLayout) {
      dirs = DEFAULT_PROJECT_DIRS; // expected: a tree that does not carry the layout module
    }
  }
  return [dirs.ctm, dirs['memda']]
    .filter(Boolean)
    .map((dir) => `${dir}/${ACCESSOR_MODULE_SUFFIX}`);
}

// Lexical module identity: only a relative specifier (`./x` / `../x`) that resolves, from the
// requiring file's own directory, to one of the canonical modules. Node's CommonJS extension
// resolution is honored for an extensionless specifier; `.json`, a directory `index`, and every
// non-relative or escaping specifier resolve to nothing.
function lexicalCanonicalModule(specifier, fromRelative, canonicalSet) {
  if (typeof specifier !== 'string' || !/^\.\.?\//.test(specifier)) return null;
  if (!fromRelative) return null;
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(fromRelative), specifier));
  if (resolved === '..' || resolved.startsWith('../')) return null;
  const withExtension = /\.(?:js|cjs|mjs)$/.test(resolved) ? resolved : `${resolved}.js`;
  return canonicalSet.has(withExtension) ? withExtension : null;
}

// Physical module identity: the canonical module must be a real, non-symlinked regular file of
// the root. The root is canonicalized first so a host whose tmpdir (or checkout) is itself
// reached through a symlink is not mistaken for a linked module.
function physicallyCanonicalModule(repoRoot, canonicalRelative, cache) {
  if (cache.has(canonicalRelative)) return cache.get(canonicalRelative);
  let ok = false;
  try {
    const root = fs.realpathSync(path.resolve(repoRoot));
    const target = path.join(root, canonicalRelative);
    ok = fs.lstatSync(target).isFile() && fs.realpathSync(target) === target;
  } catch (_unprovable) {
    ok = false; // expected: an absent or unreadable module proves nothing
  }
  cache.set(canonicalRelative, ok);
  return ok;
}

function parseSource(source, relativePath) {
  if (!acorn) {
    throw new AccessorScanError(`[stabilization-flag-accessors] acorn is not installed, so ${relativePath} cannot be proven accessor-free (an unprovable file must not read as "no surface")`);
  }
  const text = String(source == null ? '' : source);
  let refusal = null;
  for (const sourceType of ['script', 'module']) {
    try {
      // A CommonJS module may use a top-level `return` (Node wraps the file in a function), so the
      // script pass allows it -- that is what packages/ctm/bin/flip-read-census-preload.js
      // needs, and refusing it would report the whole repository as unprovable.
      return acorn.parse(text, {
        ecmaVersion: 'latest',
        sourceType,
        allowHashBang: true,
        allowReturnOutsideFunction: sourceType === 'script',
      });
    } catch (error) {
      refusal = error;
    }
  }
  throw new AccessorScanError(`[stabilization-flag-accessors] ${relativePath} does not parse (${refusal && refusal.message}); an unprovable file must not read as "no surface"`);
}

function patternNames(pattern, out) {
  if (!pattern) return out;
  switch (pattern.type) {
    case 'Identifier': out.push(pattern.name); break;
    case 'ObjectPattern':
      for (const property of pattern.properties) {
        patternNames(property.type === 'RestElement' ? property.argument : property.value, out);
      }
      break;
    case 'ArrayPattern': for (const element of pattern.elements) patternNames(element, out); break;
    case 'RestElement': patternNames(pattern.argument, out); break;
    case 'AssignmentPattern': patternNames(pattern.left, out); break;
    default: break; // expected: a target shape that binds no name (a member expression)
  }
  return out;
}

function childNodes(node) {
  const out = [];
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range' || key === '__kind') continue;
    const value = node[key];
    if (Array.isArray(value)) {
      for (const entry of value) if (entry && typeof entry.type === 'string') out.push(entry);
    } else if (value && typeof value.type === 'string') out.push(value);
  }
  return out;
}

// The nearest scope that declares `name`, or null. Scope objects come from analyzeScopes, whose
// `names` map already records every declaration form (parameters, `var` hoists, let/const/class,
// function declarations, catch parameters, loop and destructured bindings, and `x = ...` writes).
function resolvingScope(scope, name) {
  for (let current = scope; current; current = current.parent) {
    if (current.names.has(name)) return current;
  }
  return null;
}

// A scope may declare a name more than once (`var x` twice, a declarator plus an assignment); that
// is ambiguous and never attested, even when one of the declarations looks canonical.
function unambiguous(scope, name) {
  const declarations = scope && scope.names.get(name);
  return Array.isArray(declarations) && declarations.length === 1;
}

function analyzer({ resolveCanonicalModule, scopeFor, owned = null, sharedIdentities = null }) {
  const reads = []; // { name, module }
  const identities = sharedIdentities || new Map(); // canonical module path -> { mutated }
  const holders = new Map(); // scope -> Map<name, { module }>
  const methods = new Map(); // scope -> Map<name, { module }>
  let requireWritten = false;
  let dynamicLexicalScope = false;

  function identity(canonicalRelative) {
    let row = identities.get(canonicalRelative);
    if (!row) {
      row = { mutated: false };
      identities.set(canonicalRelative, row);
    }
    return row;
  }

  function invalidate(canonicalRelative) {
    identity(canonicalRelative).mutated = true;
  }

  function bindIn(table, scope, name, value) {
    if (!scope || !name) return;
    if (!table.has(scope)) table.set(scope, new Map());
    table.get(scope).set(name, value);
  }

  function bindingIn(table, scope, name) {
    if (!name) return null;
    const owner = resolvingScope(scope, name);
    if (!owner || !unambiguous(owner, name)) return null;
    const found = table.get(owner);
    return found ? found.get(name) || null : null;
  }

  // `require('<canonical>')`, or null. The loader must be unattested: a `require` declaration in
  // any enclosing scope, or any write to `require` anywhere in the file, refuses every inline
  // canonical call in that file.
  function canonicalRequireCall(node, scope) {
    if (!node || node.type !== 'CallExpression' || node.optional) return null;
    if (!node.callee || node.callee.type !== 'Identifier' || node.callee.name !== 'require') return null;
    if (!Array.isArray(node.arguments) || node.arguments.length !== 1) return null;
    if (resolvingScope(scope, 'require')) return null;
    const literal = node.arguments[0];
    if (!literal || literal.type !== 'Literal' || typeof literal.value !== 'string') return null;
    return resolveCanonicalModule(literal.value);
  }

  function holderModuleOf(node, scope) {
    if (!node) return null;
    if (node.type === 'Identifier') {
      const binding = bindingIn(holders, scope, node.name);
      return binding ? binding.module : null;
    }
    const field = ownedField(node, scope);
    return field?.kind === 'holder' ? field.module : null;
  }

  function ownedState(node, scope) {
    return owned && node?.type === 'Identifier' && owned.aliases.has(node.name)
      && resolvingScope(scope, node.name) === owned.program && unambiguous(owned.program, node.name);
  }

  function ownedField(node, scope) {
    return node?.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier'
      && ownedState(node.object, scope) ? owned.fields.get(node.property.name) : null;
  }

  function record(argument, canonicalRelative, method) {
    if (!argument || argument.type !== 'Literal' || typeof argument.value !== 'string') return;
    if (!FLAG_NAME_PATTERN.test(argument.value)) return;
    reads.push({ name: argument.value, module: canonicalRelative, method, start: argument.start, end: argument.end });
  }

  // Returns true when the declarator's init was CONSUMED as the attested module reference, so the
  // caller does not then treat it as a value use and invalidate the very identity it just bound.
  function bindDeclarator(kind, declarator, scope) {
    if (kind !== 'const' || !declarator || !declarator.id) return false;
    const { id, init } = declarator;
    if (id.type === 'Identifier') {
      const canonicalRelative = canonicalRequireCall(init, scope);
      if (!canonicalRelative) return false;
      bindIn(holders, scope, id.name, { module: canonicalRelative });
      return true;
    }
    if (id.type !== 'ObjectPattern') return false;
    const fromModule = canonicalRequireCall(init, scope);
    const module = fromModule || holderModuleOf(init, scope);
    if (!module) return false;
    for (const property of id.properties) {
      if (property.type !== 'Property' || property.computed) continue;
      const method = property.key && property.key.name;
      if (!ACCESSOR_METHOD_SET.has(method) || property.value.type !== 'Identifier') continue;
      bindIn(methods, scope, property.value.name, { module, method });
    }
    return true; // the module call, or the holder identifier, was the destructure source
  }

  // Only expression positions inside a binding pattern: a default value, or a computed key.
  function visitPatternExpressions(pattern, scope) {
    if (!pattern) return;
    switch (pattern.type) {
      case 'AssignmentPattern': visit(pattern.right, scope); return visitPatternExpressions(pattern.left, scope);
      case 'ObjectPattern':
        for (const property of pattern.properties) {
          if (property.type === 'RestElement') { visitPatternExpressions(property.argument, scope); continue; }
          if (property.computed) visit(property.key, scope);
          visitPatternExpressions(property.value, scope);
        }
        return;
      case 'ArrayPattern': for (const element of pattern.elements) visitPatternExpressions(element, scope); return;
      case 'RestElement': return visitPatternExpressions(pattern.argument, scope);
      default: return; // an Identifier here is a binding name, not a reference
    }
  }

  // A canonical object used in a position this scanner cannot attest: its properties may have been
  // replaced, so the module identity is invalidated for the whole file.
  function visitValue(node, scope) {
    if (!node) return;
    if (ownedState(node, scope)) { owned.safety.unsafe = 'owned state object escapes'; return; }
    const ownedValue = ownedField(node, scope);
    if (ownedValue) return invalidate(ownedValue.module);
    if (node.type === 'Identifier') {
      const module = holderModuleOf(node, scope);
      if (module) return invalidate(module);
    }
    if (node.type === 'CallExpression') {
      const module = canonicalRequireCall(node, scope);
      if (module) return invalidate(module);
    }
    return visit(node, scope);
  }

  function visitCall(node, scope) {
    const args = Array.isArray(node.arguments) ? node.arguments : [];
    const callee = node.callee;
    if (node.type === 'NewExpression') {
      visitValue(callee, scope);
      for (const argument of args) visitValue(argument, scope);
      return;
    }
    if (callee?.type === 'Identifier' && callee.name === 'eval' && !resolvingScope(scope, 'eval')) dynamicLexicalScope = true;
    const stateMethod = ownedField(callee, scope);
    if (stateMethod?.kind === 'method') {
      if (!node.optional && !callee.optional) record(args[0], stateMethod.module, stateMethod.method);
      for (const argument of args) visitValue(argument, scope);
      return;
    }
    if (callee && callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier') {
      const method = callee.property.name;
      const inline = canonicalRequireCall(callee.object, scope);
      const holder = inline ? null : holderModuleOf(callee.object, scope);
      if (ACCESSOR_METHOD_SET.has(method)) {
        if (inline && !node.optional && !callee.optional) record(args[0], inline, method);
        else if (holder && !node.optional && !callee.optional) record(args[0], holder, method);
        else visitValue(callee.object, scope);
      } else if (inline) {
        // Any other member call on a canonical object can replace its properties
        // (`flags.__defineGetter__('strFlag', ...)`), so it invalidates the module identity.
        invalidate(inline);
      } else if (holder) {
        invalidate(holder);
      } else if (ownedState(callee.object, scope)) {
        // A static call of another state field is not an accessor/module value escape.
        // Its actual member body is scanned separately; this does not grant that field
        // accessor identity or perform interprocedural/constant propagation.
      } else {
        visitValue(callee.object, scope);
      }
    } else if (callee && callee.type === 'Identifier') {
      const binding = bindingIn(methods, scope, callee.name);
      if (binding) record(args[0], binding.module, binding.method);
      else if (callee.name !== 'require') visitValue(callee, scope);
    } else {
      visitValue(callee, scope);
    }
    for (const argument of args) visitValue(argument, scope);
  }

  function visitMember(node, scope) {
    if (node.computed) {
      // `flags[name]`: the property is not attested (a read cannot rebind, so the object survives,
      // but no accessor call can be recognized through a computed key).
      if (ownedState(node.object, scope)) owned.safety.unsafe = 'computed owned state access';
      else visitValue(node.object, scope);
      return visitValue(node.property, scope);
    }
    if (holderModuleOf(node.object, scope) || ownedState(node.object, scope)) return; // a property read
    return visitValue(node.object, scope);
  }

  // An assignment target, an update target, or a `delete` operand.
  function visitTarget(target, scope) {
    if (!target) return;
    if (target.type === 'ObjectPattern') {
      for (const property of target.properties) {
        if (property.computed) visitValue(property.key, scope);
        visitTarget(property.type === 'RestElement' ? property.argument : property.value, scope);
      }
      return;
    }
    if (target.type === 'ArrayPattern') {
      for (const element of target.elements) visitTarget(element, scope);
      return;
    }
    if (target.type === 'RestElement') return visitTarget(target.argument, scope);
    if (target.type === 'AssignmentPattern') {
      visitTarget(target.left, scope);
      return visitValue(target.right, scope);
    }
    if (target.type === 'Identifier') {
      if (ownedState(target, scope)) owned.safety.unsafe = 'owned state binding overwritten';
      if (target.name === 'require') requireWritten = true;
      const module = holderModuleOf(target, scope);
      if (module) invalidate(module);
      return;
    }
    if (target.type === 'MemberExpression') {
      if (ownedState(target.object, scope)) {
        if (target.computed) owned.safety.unsafe = 'computed owned state write';
        const field = ownedField(target, scope);
        if (field) invalidate(field.module);
        return;
      }
      const inline = canonicalRequireCall(target.object, scope);
      const holder = inline ? null : holderModuleOf(target.object, scope);
      if (inline) invalidate(inline);
      else if (holder) invalidate(holder);
      else visitValue(target.object, scope);
      if (target.computed) visitValue(target.property, scope);
      return;
    }
    for (const name of patternNames(target, [])) if (name === 'require') requireWritten = true;
  }

  function visitStatements(statements, scope) {
    for (const statement of statements || []) visit(statement, scope);
  }

  function visit(node, scope) {
    if (!node || typeof node.type !== 'string') return;
    const inner = scopeFor.get(node) || scope;
    switch (node.type) {
      case 'Program':
      case 'BlockStatement':
      case 'StaticBlock':
        return visitStatements(node.body, inner);
      case 'SwitchStatement':
        visitValue(node.discriminant, inner);
        for (const branch of node.cases) visit(branch, inner);
        return;
      case 'SwitchCase':
        visit(node.test, inner);
        return visitStatements(node.consequent, inner);
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        for (const parameter of node.params) visitPatternExpressions(parameter, inner);
        return visit(node.body, inner);
      case 'CatchClause':
        visitPatternExpressions(node.param, inner);
        return visit(node.body, inner);
      case 'ForStatement':
        visit(node.init || node.left, inner);
        visit(node.test, inner);
        visit(node.update, inner);
        return visit(node.body, inner);
      case 'ForInStatement':
      case 'ForOfStatement':
        if (node.left.type === 'VariableDeclaration') visit(node.left, inner);
        else visitTarget(node.left, inner);
        visitValue(node.right, inner);
        return visit(node.body, inner);
      case 'WithStatement':
        dynamicLexicalScope = true;
        return;
      case 'ClassExpression':
        // The shared scope API does not bind a named class expression's self-name.
        // Refuse this unsupported lexical environment rather than trusting an outer alias.
        if (node.id && !owned) dynamicLexicalScope = true;
        visitValue(node.superClass, inner);
        return visit(node.body, inner);
      case 'VariableDeclaration':
        for (const declarator of node.declarations) {
          const consumed = bindDeclarator(node.kind, declarator, inner);
          visitPatternExpressions(declarator.id, inner);
          if (!consumed) visitValue(declarator.init, inner);
        }
        return;
      case 'ClassDeclaration':
        visitValue(node.superClass, inner);
        return visit(node.body, inner);
      case 'ClassBody':
        for (const member of node.body) visit(member, inner);
        return;
      case 'MethodDefinition':
      case 'PropertyDefinition':
        if (node.computed) visitValue(node.key, inner);
        return visit(node.value, inner);
      case 'ExpressionStatement': return visit(node.expression, inner);
      case 'IfStatement':
        visit(node.test, inner);
        visit(node.consequent, inner);
        return visit(node.alternate, inner);
      case 'WhileStatement':
      case 'DoWhileStatement':
        visit(node.test, inner);
        return visit(node.body, inner);
      case 'TryStatement':
        visit(node.block, inner);
        visit(node.handler, inner);
        return visit(node.finalizer, inner);
      case 'LabeledStatement': return visit(node.body, inner);
      case 'ReturnStatement':
      case 'ThrowStatement': return visitValue(node.argument, inner);
      case 'CallExpression':
      case 'NewExpression': return visitCall(node, inner);
      case 'MemberExpression': return visitMember(node, inner);
      case 'AssignmentExpression':
        if (owned?.initializers.has(node)) return; // the exact canonical import initializer proved by the owner collector
        if (node.left && node.left.type === 'Identifier' && node.left.name === 'require') requireWritten = true;
        visitTarget(node.left, inner);
        return visitValue(node.right, inner);
      case 'UnaryExpression':
        if (node.operator === 'delete') return visitTarget(node.argument, inner);
        return visitValue(node.argument, inner);
      case 'UpdateExpression': return visitTarget(node.argument, inner);
      case 'Identifier': {
        if (ownedState(node, inner)) { owned.safety.unsafe = 'owned state object escapes'; return; }
        const module = holderModuleOf(node, inner);
        if (module) invalidate(module); // a canonical object used as a plain value
        return;
      }
      case 'ObjectExpression':
        for (const property of node.properties) {
          if (property.type === 'SpreadElement') { visitValue(property.argument, inner); continue; }
          if (property.computed) visitValue(property.key, inner);
          visitValue(property.value, inner);
        }
        return;
      case 'ArrayExpression': for (const element of node.elements) visitValue(element, inner); return;
      case 'TemplateLiteral': for (const expression of node.expressions) visitValue(expression, inner); return;
      case 'TaggedTemplateExpression':
        visitValue(node.tag, inner);
        return visit(node.quasi, inner);
      case 'ConditionalExpression':
        visitValue(node.test, inner);
        visitValue(node.consequent, inner);
        return visitValue(node.alternate, inner);
      case 'LogicalExpression':
      case 'BinaryExpression':
        visitValue(node.left, inner);
        return visitValue(node.right, inner);
      case 'SequenceExpression': for (const expression of node.expressions) visitValue(expression, inner); return;
      case 'SpreadElement': return visitValue(node.argument, inner);
      case 'ChainExpression': return visit(node.expression, inner); // inspect effects; optional reads are not attested
      default:
        // An unenumerated node type: walk its children as expression positions, so an identifier
        // reached this way is refused rather than trusted (fail closed).
        for (const child of childNodes(node)) visitValue(child, inner);
        return;
    }
  }

  return {
    run(ast) {
      visit(ast, null);
      // A file that WRITES `require` at all loses every accessor read: the write may precede or
      // follow any of them, so no read in that file can be attributed to the module loader. The
      // check lives here, after the whole file has been seen, so declaration order cannot matter.
      if (owned && (requireWritten || dynamicLexicalScope)) owned.safety.unsafe = 'owned module has an unprovable lexical/loader context';
      if (requireWritten || dynamicLexicalScope) return [];
      const occurrences = [];
      for (const read of reads) {
        // Trust is decided once the whole file has been seen: a module mutated or escaped anywhere
        // is refused at every site, before and after the mutation alike.
        if (identity(read.module).mutated) continue;
        occurrences.push(read);
      }
      return occurrences.sort((a, b) => a.start - b.start);
    },
  };
}

// The literal accessor occurrences, in source order. start/end are JavaScript UTF-16 offsets
// enclosing the flag-name argument; equal names at distinct sites remain distinct occurrences.
// `relativePath` is the file's repository-relative path (the inventory walker's
// own spelling); `repoRoot` defaults to THIS checkout's repository root, so a legacy two-argument
// caller never silently drops to lexical-only authority -- pass an explicit root to scan another
// tree. Never executes the source, never touches the environment. Throws AccessorScanError when the
// file cannot be proven (missing parser, or a scannable file that does not parse); a source outside
// `.js`/`.cjs`/`.mjs` is a documented skip that returns an empty list.
function scanAccessorFlagOccurrences(source, { relativePath, repoRoot = REPO_ROOT } = {}) {
  const rel = normalizeRelative(relativePath);
  if (!rel || !SCANNABLE_EXTENSIONS.has(path.posix.extname(rel))) return [];
  const ast = parseSource(source, rel);
  const { scopeFor } = scopeAnalyzer()(ast);
  const canonical = new Set(canonicalAccessorModules(repoRoot));
  const physical = new Map();
  const resolveCanonicalModule = (specifier) => {
    const resolved = lexicalCanonicalModule(specifier, rel, canonical);
    if (!resolved || repoRoot == null) return null;
    return physicallyCanonicalModule(repoRoot, resolved, physical) ? resolved : null;
  };
  return analyzer({ resolveCanonicalModule, scopeFor }).run(ast);
}

function scanAccessorFlagReads(source, options = {}) {
  return [...new Set(scanAccessorFlagOccurrences(source, options).map(site => site.name))].sort();
}

function scanOwnedAccessorFlagOccurrences(repoRoot = REPO_ROOT) {
  if (repoRoot == null) throw new AccessorScanError('owned accessor scan requires an actual repository root');
  const root = fs.realpathSync(path.resolve(repoRoot));
  return require('./stabilization-owned-flag-accessors')(root, {
    parseSource, analyzeScopes: scopeAnalyzer(), childNodes, resolvingScope, unambiguous,
    lexicalCanonicalModule, physicallyCanonicalModule, canonicalAccessorModules,
    ACCESSOR_METHODS, analyzer, AccessorScanError,
  });
}

module.exports = {
  ACCESSOR_METHODS,
  FLAG_NAME_PATTERN,
  REPO_ROOT,
  AccessorScanError,
  canonicalAccessorModules,
  lexicalCanonicalModule,
  scanAccessorFlagReads,
  scanAccessorFlagOccurrences,
  scanOwnedAccessorFlagOccurrences,
};
