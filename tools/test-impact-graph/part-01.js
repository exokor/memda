// @a4-section test-impact-graph/part-01 -- moved verbatim from ../test-impact-graph.js (V lines 227-1098) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
const require = srv.$require;
let DEFAULT_ROOTS, JS_EXTENSIONS, RESOLVE_EXTENSIONS, acorn, children, corePathSpec, crypto,
  declaredInputGlobsFor, exec, fs, globRe, listRootFiles, logicalRead, path, sourceDigestLib, toPosix;
srv.$mirrors({
  DEFAULT_ROOTS: (v) => { DEFAULT_ROOTS = v; }, JS_EXTENSIONS: (v) => { JS_EXTENSIONS = v; },
  RESOLVE_EXTENSIONS: (v) => { RESOLVE_EXTENSIONS = v; }, acorn: (v) => { acorn = v; },
  children: (v) => { children = v; }, corePathSpec: (v) => { corePathSpec = v; },
  crypto: (v) => { crypto = v; }, declaredInputGlobsFor: (v) => { declaredInputGlobsFor = v; },
  exec: (v) => { exec = v; }, fs: (v) => { fs = v; }, globRe: (v) => { globRe = v; },
  listRootFiles: (v) => { listRootFiles = v; }, logicalRead: (v) => { logicalRead = v; },
  path: (v) => { path = v; }, sourceDigestLib: (v) => { sourceDigestLib = v; },
  toPosix: (v) => { toPosix = v; },
});
// @a4-prelude-end

// ---------------------------------------------------------------------------
// Source scanning: comment-stripping + require/import extraction
// ---------------------------------------------------------------------------

// Replaces `//` and `/* */` comment bodies with spaces (preserving string
// length and newlines, so nothing else shifts), leaving string/template
// literal contents untouched -- a require() call's own string argument must
// survive this pass unmodified. Not a full parser: template-literal `${...}`
// interpolation is tracked only well enough not to mistake a `/` inside one
// for the start of a comment.
function stripComments(source) {
  let out = '';
  let i = 0;
  const n = source.length;
  let state = 'code'; // code | line-comment | block-comment | single | double | template
  let templateDepth = 0;
  while (i < n) {
    const c = source[i];
    const c2 = source[i + 1];
    if (state === 'code') {
      if (c === '/' && c2 === '/') { state = 'line-comment'; out += '  '; i += 2; continue; }
      if (c === '/' && c2 === '*') { state = 'block-comment'; out += '  '; i += 2; continue; }
      if (c === "'") { state = 'single'; out += c; i += 1; continue; }
      if (c === '"') { state = 'double'; out += c; i += 1; continue; }
      if (c === '`') { state = 'template'; out += c; i += 1; continue; }
      out += c; i += 1; continue;
    }
    if (state === 'line-comment') {
      if (c === '\n') { state = 'code'; out += c; i += 1; continue; }
      out += ' '; i += 1; continue;
    }
    if (state === 'block-comment') {
      if (c === '*' && c2 === '/') { state = 'code'; out += '  '; i += 2; continue; }
      out += (c === '\n' ? '\n' : ' '); i += 1; continue;
    }
    if (state === 'single' || state === 'double') {
      const quote = state === 'single' ? "'" : '"';
      if (c === '\\') { out += c + (c2 || ''); i += 2; continue; }
      out += c; i += 1;
      if (c === quote) state = 'code';
      continue;
    }
    if (state === 'template') {
      if (c === '\\') { out += c + (c2 || ''); i += 2; continue; }
      if (c === '`' && templateDepth === 0) { out += c; i += 1; state = 'code'; continue; }
      out += c; i += 1;
      continue;
    }
  }
  return out;
}

// Extracts { specs: [specString...], dynamicCount: number } from a source's
// comment-stripped text. `specs` are the literal module specifiers this file
// statically depends on. `dynamicCount` is how many require()/require.resolve()
// call sites had a non-literal, non-segment-literal argument we deliberately
// did not follow.
// Finds every `require(` / `require.resolve(` call site and extracts its
// full argument text with balanced parens (a naive `[^)]*` capture breaks the
// moment the argument itself contains a nested call, e.g.
// `require(path.join(__dirname, 'x.js'))`).
function findRequireCallArgs(source) {
  const out = [];
  const callRe = /require(\.resolve)?\s*\(/g;
  let m;
  while ((m = callRe.exec(source))) {
    let i = m.index + m[0].length; // just past the opening '('
    let depth = 1;
    const start = i;
    while (i < source.length && depth > 0) {
      const c = source[i];
      if (c === '(') depth += 1;
      else if (c === ')') depth -= 1;
      i += 1;
    }
    if (depth !== 0) continue; // unbalanced -- malformed/unsupported source, skip
    out.push(source.slice(start, i - 1).trim());
    callRe.lastIndex = i;
  }
  return out;
}

function extractRequires(strippedSource) {
  const specs = [];
  let dynamicCount = 0;

  for (const arg of findRequireCallArgs(strippedSource)) {
    const literal = /^(['"])(.*)\1$/.exec(arg);
    if (literal) {
      specs.push(literal[2]);
      continue;
    }
    const segMatch = /^path\.(?:resolve|join)\(\s*__dirname\s*(?:,\s*(.+))?\)$/.exec(arg);
    if (segMatch) {
      const rest = segMatch[1];
      if (!rest) { specs.push('.'); continue; }
      const segments = splitTopLevelArgs(rest);
      const literalSegs = [];
      let allLiteral = segments.length > 0;
      for (const seg of segments) {
        const segLit = /^(['"])(.*)\1$/.exec(seg.trim());
        if (!segLit) { allLiteral = false; break; }
        literalSegs.push(segLit[2]);
      }
      if (allLiteral) {
        specs.push('./' + literalSegs.join('/'));
        continue;
      }
    }
    dynamicCount += 1;
  }

  // import x from '...'; export * from '...'; import '...';
  const importRe = /(?:^|[\s;{}(),])(?:import|export)\b[^'"\n;]*?\bfrom\s*(['"])([^'"]+)\1|(?:^|[\s;])import\s*(['"])([^'"]+)\3\s*;/gm;
  let m;
  while ((m = importRe.exec(strippedSource))) {
    const spec = m[2] || m[4];
    if (spec) specs.push(spec);
  }

  return { specs, dynamicCount };
}

// CommonJS files can contain constructs -- a top-level `return`,
// two `function` declarations with the same name in the same scope -- that
// are perfectly legal as a script but rejected by acorn's stricter ES module
// grammar. A module-mode parse failure is not necessarily a real syntax
// error, so we retry as a script (allowReturnOutsideFunction) before treating
// the file as a genuine scan error. A file that fails BOTH parses is a real
// scan error.
function parseWithFallback(source) {
  try {
    return { ast: acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true }), error: null };
  } catch (moduleError) {
    try {
      return { ast: acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true, allowReturnOutsideFunction: true }), error: null };
    } catch (scriptError) {
      return { ast: null, error: String(scriptError.message) };
    }
  }
}

// parseFile(relPath, source) -> { edges: string[], readEdges: string[], dynamicCount: number, scanError: string|null }
// `edges` are the raw (unresolved) require/import module specifiers this file
// statically depends on; `readEdges` are the raw (unresolved) source-text
// read (fs.readFileSync/readFile) specifiers -- kept separate, see
// walkRequires. Resolution against rootDir/roots happens in buildGraph.
function parseFile(relPath, source) {
  const { ast, error } = parseWithFallback(source);
  if (error) return { edges: [], readEdges: [], execEdges: [], childSpecs: [], dynamicCount: 0, undeclaredSourceReads: [], unknownBaseReads: [], logicalReads: [], forwardedArgumentSites: [], scanError: error };
  const { specs, readSpecs, execSpecs, childSpecs, dynamicCount, undeclaredSourceReads, unknownBaseReads, logicalReads, forwardedArgumentSites } = walkRequires(ast, source, relPath);
  return { edges: specs, readEdges: readSpecs, execEdges: execSpecs, childSpecs, dynamicCount, undeclaredSourceReads, unknownBaseReads, logicalReads, forwardedArgumentSites, scanError: null };
}

// resolveSpecNode(node, constSpecs) -> spec string | string[] | null
// Generalized specifier resolver shared by require()/require.resolve() and by
// source-text read calls (fs.readFileSync/readFile). `constSpecs`, when given,
// is a Map<identifierName, specString> of file-level `const` bindings already
// known to resolve to a literal spec (see collectConstSpecs below) -- this is
// how the dominant `const ROOT = path.join(__dirname, '..'); ...
// readFileSync(path.join(ROOT, 'server.js'))` idiom, and the
// `const X = path.join(__dirname, 'a', 'b'); readFileSync(X)` idiom, resolve.
// Passing no constSpecs (the require()/require.resolve() call sites, which
// never used consts before this change and are not being widened here)
// reproduces the exact prior requireSpecifier behavior -- only a literal
// `__dirname` base is recognised.
function literalNode(node) { return node?.type === 'Literal' && typeof node.value === 'string' ? node.value : null; }
function resolveSpecNode(node, constSpecs) {
  const direct = literalNode(node);
  if (direct !== null) return direct;
  if (constSpecs && node?.type === 'Identifier' && constSpecs.has(node.name)) return constSpecs.get(node.name);
  // Branch-bearing expressions (only when a constSpecs map is supplied, so the
  // require()/require.resolve() call sites keep their exact prior behaviour):
  // `A || B`, `A ?? B` and `c ? A : B` resolve to the deduped array of every
  // branch that reduced to a string. A branch that does not resolve (e.g. an
  // `process.env.X` operand) simply contributes nothing; no branch -> null.
  if (constSpecs && node?.type === 'LogicalExpression' && (node.operator === '||' || node.operator === '??')) {
    return branchSpecs([resolveSpecNode(node.left, constSpecs), resolveSpecNode(node.right, constSpecs)]);
  }
  if (constSpecs && node?.type === 'ConditionalExpression') {
    return branchSpecs([resolveSpecNode(node.consequent, constSpecs), resolveSpecNode(node.alternate, constSpecs)]);
  }
  // require.resolve('<static string>') resolves like require('<static string>')
  // -- only on the read-argument path (constSpecs supplied), never at the
  // require() call sites themselves.
  if (constSpecs && node?.type === 'CallExpression' && isRequireResolveCallee(node.callee) && node.arguments.length === 1) return literalNode(node.arguments[0]);
  if (!isPathCall(node, constSpecs) || node.arguments.length === 0) return null;
  const [baseNode, ...restArgs] = node.arguments;
  let baseSpecs = null;
  if (baseNode.type === 'Identifier' && baseNode.name === '__dirname') baseSpecs = ['.'];
  else if (constSpecs && baseNode.type === 'Identifier' && constSpecs.has(baseNode.name)) baseSpecs = specList(constSpecs.get(baseNode.name));
  // v18: the base is itself a call -- `path.join(path.resolve(__dirname, '..'), 'bin', 'x.js')`,
  // the nested spelling repo-root-join-lint accepts in place of the binScript() resolver.
  else if (baseNode.type === 'CallExpression') baseSpecs = specList(resolveSpecNode(baseNode, constSpecs));
  if (baseSpecs === null) return null;
  const segments = restArgs.map(literalNode);
  if (!segments.every((segment) => segment !== null)) return null;
  const joined = baseSpecs.map((baseSpec) => {
    if (segments.length === 0) return baseSpec;
    return baseSpec === '.' ? `./${segments.join('/')}` : `${baseSpec}/${segments.join('/')}`;
  });
  return joined.length === 1 ? joined[0] : branchSpecs([joined]);
}
// A forwarded require ARGUMENT site CANDIDATE: `X.__require(<non-literal>)`, the spelling a split
// fragment gives the ENTRY's own require (tools/split-file/rewrite-ops.js). Only a candidate -- no
// count is trusted until tools/forwarded-require-sites.js proves the ownership and the binding.
function forwardedAliasCall(node) {
  const callee = node.callee;
  if (callee.type !== 'MemberExpression' || callee.computed) return false;
  if (callee.property.type !== 'Identifier' || callee.property.name !== '__require') return false;
  return Boolean(node.arguments[0]) && literalNode(node.arguments[0]) === null;
}

function isRequireResolveCallee(callee) {
  return callee?.type === 'MemberExpression' && !callee.computed && callee.object.type === 'Identifier' && callee.object.name === 'require' && callee.property.name === 'resolve';
}
// `require('path')` / `require('node:path')` itself.
function isRequirePathCall(node) {
  return node?.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'require' && node.arguments.length === 1 && ['path', 'node:path'].includes(literalNode(node.arguments[0]));
}
// path.join/resolve. Without a constSpecs context only the identifier `path`
// counts (the exact prior behaviour); with one, any module-scope alias bound by
// `const X = require('path'|'node:path')` and the inline `require('path').join`
// form count as the path module too.
function isPathCall(node, ctx) {
  if (node?.type !== 'CallExpression' || node.callee.type !== 'MemberExpression' || node.callee.computed) return false;
  if (!['join', 'resolve'].includes(node.callee.property.name)) return false;
  const object = node.callee.object;
  if (object.type === 'Identifier') return object.name === 'path' || !!(ctx && ctx.pathNames && ctx.pathNames.has(object.name));
  return !!ctx && isRequirePathCall(object);
}
// specList(x) -> string[] for a resolver result (string | string[] | null).
function specList(value) { return value === null || value === undefined ? [] : Array.isArray(value) ? value : [value]; }
// branchSpecs(results) -> deduped string | string[] | null: one branch stays a plain string.
function branchSpecs(results) {
  const all = [...new Set(results.flatMap(specList))];
  if (all.length === 0) return null;
  return all.length === 1 ? all[0] : all;
}

// True iff `node` is a callee shape that reads source text: `fs.readFileSync`,
// `fs.readFile`, `fs.promises.readFile`, an `fsp.readFile`-style alias
// (MemberExpression whose final property is `readFile`/`readFileSync`,
// regardless of the object chain), or a destructured `readFileSync`/
// `readFile` identifier. Deliberately simple (per spec): no check that the
// object chain actually originates from `require('fs')` -- a same-named
// non-fs helper is an extremely rare false positive and, even then, only ever
// ADDS a (usually harmless) edge, never removes real coverage.
function isReadFileCallee(callee) {
  if (callee.type === 'Identifier') return callee.name === 'readFileSync' || callee.name === 'readFile';
  if (callee.type === 'MemberExpression' && callee.property.type === 'Identifier') {
    return callee.property.name === 'readFileSync' || callee.property.name === 'readFile';
  }
  return false;
}

// isSourceLike(text): does a read's argument text name product source
// (server.js, or a lib/public/workers/bin directory)? Tmp paths, fixtures and
// argv stay invisible, exactly as before undeclaredSourceReads existed.
// A bare quoted segment ('public', as in path.join(__dirname, '..', 'public', ...)) counts too.
const SOURCE_LIKE_RE = /(^|[\/'"`])server\.js\b|(^|[\/'"`])(lib|public|workers|bin)\/|['"`](lib|public|workers|bin)['"`]/;
function isSourceLike(text) { return SOURCE_LIKE_RE.test(text); }
function lineOf(source, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < source.length; i += 1) if (source.charCodeAt(i) === 10) line += 1;
  return line;
}

// analyzeScopes(ast) -> { scopeFor: Map<node, scope>, program: scope }
// Declaration-based, lexically scoped resolution of identifiers used as read
// bases. Every `const`/`let`/`var`, parameter, loop variable, catch parameter,
// destructured binding and import is a declaration in its lexical scope
// (`var` hoists to the nearest function/program). An identifier resolves
// through the NEAREST scope that declares its name; there it resolves only when
// every declaration of that name in that scope gives the SAME result (a name
// declared more than once with different results, a loop variable, a
// destructured binding, an unresolvable init: ambiguous -> unresolved and
// listed). Resolution iterates to a fixed point (cap 5 passes) so a const built
// from another const resolves once that one does. Results are one of:
//   { type: 'spec', spec }  a literal spec (path.join over __dirname/consts)
//   { type: 'path' }        the path module (`const X = require('path')`/import)
//   { type: 'tmp' }         os.tmpdir() / mkdtemp[Sync]() / a tmp|temp helper call,
//                           or path.join/resolve over such a base: NOT product source
//   { type: 'unknown' }     a function parameter / process.argv-derived base
const TMP_HELPER_RE = /^(?:make|create|get|new)?_?(?:tmp|temp)(?![a-z])/i;
// Fixture helpers that return a freshly created temp git dir (coding-world): an explicit, auditable list.
const TMP_FIXTURE_HELPERS = new Set(['cloneWorld', 'pristineWorld']);
let classifyDepth = 0; // guards a helper that (mutually) returns its own call
function calleeName(callee) {
  if (callee?.type === 'Identifier') return callee.name;
  if (callee?.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier') return callee.property.name;
  return null;
}
function mentionsProcessArgv(node) {
  if (!node || typeof node.type !== 'string') return false;
  if (node.type === 'MemberExpression' && !node.computed && node.object.type === 'Identifier' && node.object.name === 'process' && node.property.name === 'argv') return true;
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) { if (value.some(mentionsProcessArgv)) return true; }
    else if (value && typeof value.type === 'string' && mentionsProcessArgv(value)) return true;
  }
  return false;
}
// classifyBase(node, ctx) -> 'tmp' | 'unknown' | null
function classifyBase(node, ctx) {
  if (!node || !ctx || !ctx.tmpNames) return null;
  if (node.type === 'AwaitExpression') return classifyBase(node.argument, ctx);
  if (node.type === 'Identifier') {
    if (ctx.tmpNames.has(node.name)) return 'tmp';
    if (ctx.unknownNames.has(node.name)) return 'unknown';
    return null;
  }
  if (node.type === 'CallExpression') {
    const name = calleeName(node.callee);
    if (name === 'tmpdir' || name === 'mkdtempSync' || name === 'mkdtemp' || (name && (TMP_HELPER_RE.test(name) || TMP_FIXTURE_HELPERS.has(name)))) return 'tmp';
    if (isPathCall(node, ctx) && node.arguments.length) return classifyBase(node.arguments[0], ctx);
    // A call to a function declared in this file whose every return is a temp base.
    if (node.callee.type === 'Identifier' && ctx.callReturns) {
      const returns = ctx.callReturns(node.callee.name);
      if (returns && returns.length && classifyDepth < 6) {
        classifyDepth += 1;
        try { if (returns.every((ret) => classifyBase(ret.arg, scopeView(ret.lexical)) === 'tmp')) return 'tmp'; } finally { classifyDepth -= 1; }
      }
    }
  }
  // A property of a temp base (`world.dir` over `world = cloneWorld()`) is still inside it.
  if (node.type === 'MemberExpression' && !node.computed && classifyBase(node.object, ctx) === 'tmp') return 'tmp';
  if (mentionsProcessArgv(node)) return 'unknown';
  return null;
}
function boundNames(pattern, out) {
  if (!pattern) return out;
  switch (pattern.type) {
    case 'Identifier': out.push(pattern.name); break;
    case 'AssignmentPattern': boundNames(pattern.left, out); break;
    case 'RestElement': boundNames(pattern.argument, out); break;
    case 'ArrayPattern': for (const element of pattern.elements) boundNames(element, out); break;
    case 'ObjectPattern': for (const property of pattern.properties) boundNames(property.type === 'Property' ? property.value : property, out); break;
    default: break;
  }
  return out;
}
const FUNCTION_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const SCOPE_TYPES = new Set(['BlockStatement', 'ForStatement', 'ForInStatement', 'ForOfStatement', 'CatchClause', 'SwitchStatement', 'StaticBlock']);
function makeScope(parent, isFunction) { return { parent, isFunction, names: new Map(), resolved: new Map(), returnsOf: parent ? parent.returnsOf : new Map() }; }
function declare(scope, name, entry) { if (!scope.names.has(name)) scope.names.set(name, []); scope.names.get(name).push(entry); }
// ScopeView(scope): the Map-shaped (has/get) + pathNames/tmpNames/unknownNames
// face resolveSpecNode and classifyBase consume, answering for the lexical scope.
function scopeLookup(scope, name) {
  for (let s = scope; s; s = s.parent) if (s.names.has(name)) return s.resolved.get(name) || null;
  return undefined;
}
function scopeView(scope) {
  const typed = (type) => ({ has: (name) => scopeLookup(scope, name)?.type === type });
  return {
    has: (name) => scopeLookup(scope, name)?.type === 'spec',
    get: (name) => scopeLookup(scope, name).spec,
    pathNames: typed('path'), tmpNames: typed('tmp'), unknownNames: typed('unknown'),
    callReturns(name) {
      for (let s = scope; s; s = s.parent) {
        if (!s.names.has(name)) continue;
        const out = [];
        for (const entry of s.names.get(name)) {
          const fn = entry.kind === 'fn' ? entry.fn : entry.init && FUNCTION_TYPES.has(entry.init.type) ? entry.init : null;
          if (!fn) return null;
          out.push(...(s.returnsOf.get(fn) || []));
        }
        return out;
      }
      return null;
    },
  };
}
function analyzeScopes(ast) {
  const scopeFor = new Map();
  const program = makeScope(null, true);
  scopeFor.set(ast, program);
  const allScopes = [program];
  const entries = []; // { scope(where declared), lexical, init }
  const assignments = []; // { name, lexical, init }
  const fnNodeOf = new Map(); // function scope -> function node
  const loopDeclarators = new Set();
  (function walk(node, lexical, functionScope) {
    if (!node || typeof node.type !== 'string') return;
    let here = lexical; let fn = functionScope;
    if (FUNCTION_TYPES.has(node.type)) {
      if (node.type === 'FunctionDeclaration' && node.id) declare(lexical, node.id.name, { kind: 'fn', fn: node });
      here = makeScope(lexical, true); fn = here; scopeFor.set(node, here); allScopes.push(here);
      here.returnsOf.set(node, node.expression ? [{ arg: node.body, lexical: here }] : []);
      fnNodeOf.set(here, node);
      if (node.type === 'FunctionExpression' && node.id) declare(here, node.id.name, { kind: 'other' });
      for (const param of node.params) for (const name of boundNames(param, [])) declare(here, name, { kind: 'param' });
    } else if (SCOPE_TYPES.has(node.type)) {
      here = makeScope(lexical, false); scopeFor.set(node, here); allScopes.push(here);
      if (node.type === 'CatchClause' && node.param) for (const name of boundNames(node.param, [])) declare(here, name, { kind: 'other' });
    } else if (node.type === 'ClassDeclaration' && node.id) {
      declare(lexical, node.id.name, { kind: 'other' });
    } else if (node.type === 'ImportDeclaration') {
      const isPath = ['path', 'node:path'].includes(node.source.value);
      for (const specifier of node.specifiers) declare(program, specifier.local.name, { kind: isPath && specifier.type !== 'ImportSpecifier' ? 'path' : 'other' });
    } else if (node.type === 'ReturnStatement' && node.argument) {
      for (let s = lexical; s; s = s.parent) if (fnNodeOf.has(s)) { s.returnsOf.get(fnNodeOf.get(s)).push({ arg: node.argument, lexical }); break; }
    } else if (node.type === 'AssignmentExpression' && node.operator === '=' && node.left.type === 'Identifier') {
      assignments.push({ name: node.left.name, lexical, init: node.right });
    } else if (node.type === 'VariableDeclarator') {
      const home = lexical; // let/const live in the lexical scope; var hoists below
      const target = node.__kind === 'var' ? functionScope : home;
      if (node.id.type === 'Identifier' && node.init) entries.push({ name: node.id.name, scope: target, lexical, init: node.init });
      else if (node.id.type === 'Identifier' && !loopDeclarators.has(node)) declare(target, node.id.name, { kind: 'blank' }); // `let x;` -- later assignments supply the value
      else for (const name of boundNames(node.id, [])) declare(target, name, { kind: 'other' });
    }
    if (node.type === 'VariableDeclaration') for (const declarator of node.declarations) declarator.__kind = node.kind;
    if ((node.type === 'ForOfStatement' || node.type === 'ForInStatement') && node.left.type === 'VariableDeclaration') for (const declarator of node.left.declarations) loopDeclarators.add(declarator);
    for (const [key, value] of Object.entries(node)) {
      if (key === '__kind') continue;
      if (Array.isArray(value)) value.forEach((child) => walk(child, here, fn));
      else if (value && typeof value.type === 'string') walk(value, here, fn);
    }
  })(ast, program, program);
  for (const entry of entries) declare(entry.scope, entry.name, { init: entry.init, lexical: entry.lexical });
  for (const assignment of assignments) {
    // `x = expr` is one more declaration of x in the scope that declares it (an undeclared global is ignored).
    for (let s = assignment.lexical; s; s = s.parent) {
      if (s.names.has(assignment.name)) { declare(s, assignment.name, { init: assignment.init, lexical: assignment.lexical }); break; }
    }
  }
  for (let pass = 0; pass < 5; pass += 1) {
    const next = [];
    for (const scope of allScopes) {
      const resolved = new Map();
      for (const [name, decls] of scope.names) {
        const results = decls.filter((entry) => entry.kind !== 'blank' || decls.length === 1).map((entry) => {
          if (entry.kind === 'blank') return null;
          if (entry.kind === 'fn') return null;
          if (entry.kind === 'param') return { type: 'unknown' };
          if (entry.kind === 'path') return { type: 'path' };
          if (entry.kind === 'other') return null;
          if (isRequirePathCall(entry.init)) return { type: 'path' };
          const view = scopeView(entry.lexical);
          const spec = resolveSpecNode(entry.init, view);
          if (spec !== null) return { type: 'spec', spec };
          const base = classifyBase(entry.init, view);
          return base ? { type: base } : null;
        });
        if (!results.length || results.some((r) => r === null)) continue;
        const first = JSON.stringify(results[0]);
        if (results.every((r) => JSON.stringify(r) === first)) resolved.set(name, results[0]);
      }
      next.push(resolved);
    }
    let changed = false;
    allScopes.forEach((scope, index) => {
      if (JSON.stringify([...scope.resolved]) !== JSON.stringify([...next[index]])) changed = true;
      scope.resolved = next[index];
    });
    if (!changed) break;
  }
  return { scopeFor, program };
}
// collectConstSpecs(ast) -> Map<identifierName, specString|specString[]> of the
// PROGRAM-scope names that resolve (the pre-existing export shape), carrying the
// module-scope pathNames/tmpNames/unknownNames Sets.
function collectConstSpecs(ast) {
  const { program } = analyzeScopes(ast);
  const map = new Map();
  map.pathNames = new Set(); map.tmpNames = new Set(); map.unknownNames = new Set();
  for (const [name, result] of program.resolved) {
    if (result.type === 'spec') map.set(name, result.spec);
    else if (result.type === 'path') map.pathNames.add(name);
    else if (result.type === 'tmp') map.tmpNames.add(name);
    else map.unknownNames.add(name);
  }
  return map;
}

// walkRequires(ast, source) -> { specs, readSpecs, dynamicCount, undeclaredSourceReads }
// `specs` are require()/require.resolve()/import specifiers -- exactly the
// pre-existing set, UNCHANGED by source-text reads: merging read specs into
// `specs` made a read TRANSITIVE through the read
// target's own requires -- a test reading server.js as text was wrongly
// selected by any change to anything server.js requires, ~235 tests deep).
// `readSpecs` are fs.readFileSync/readFile specifiers, kept in a SEPARATE
// list so assembleGraphFromRecords can resolve them into a SEPARATE
// `readReverse` map -- a text read is a terminal edge: it selects readers of
// the changed file directly, but never propagates through what the read
// target itself requires.
//
// `execSpecs` (v12) and `childSpecs` (v17) are the SPAWN-side specifiers:
// exec-reference candidates (`tools/<name>.js|sh`, v12) and CHILD-ENTRY candidates (a
// resolver-evaluable value ending in a JS extension in a module that requires
// child_process / worker_threads, v17). Both are raw candidates -- assembleGraphFromRecords
// keeps only the ones that name a tracked file on disk. Their shapes and evaluator twins
// live in tools/test-impact-graph-children.js (own module: this file is frozen); the exec
// EVALUATOR is in tools/test-impact-graph-exec.js (v18, own module for the same reason) and is
// handed this file's own resolver, so a spawn argument resolves exactly like a require.
function walkRequires(ast, source = '', fromRelPath = '') {
  const { CHILD_SPEC_SHAPE, CHILD_RUNTIME_MODULES } = children();
  const { candidate: execCandidate, candidates: execCandidates } = exec().makeExecScanner({ resolveSpecNode, isPathCall, specList });
  const specs = []; const logicalReads = [];
  const readSpecs = [];
  const execSet = new Set();
  const childSet = new Set();
  let requiresChildRuntime = false;
  const skipExec = new Set(); // require()/import/read first-arguments already own a dedicated edge kind
  const readArguments = new WeakSet(); // v19: read arguments, where a forwarded seam resolve may sit
  function noteChildCandidate(value) {
    for (const one of specList(value)) {
      if (typeof one !== 'string' || one.length > 300) continue;
      if (CHILD_SPEC_SHAPE.test(one)) childSet.add(one);
    }
  }
  const undeclaredSourceReads = [];
  const unknownBaseReads = [];
  const forwardedArgumentSites = [];
  let dynamicCount = 0;
  const { scopeFor } = analyzeScopes(ast);
  let constSpecs = scopeView(scopeFor.get(ast));
  function literal(node) { return literalNode(node); }
  function requireSpecifier(node) { return resolveSpecNode(node, null) ?? corePathSpec(node, fromRelPath); }
  function visit(node) {
    if (!node || typeof node.type !== 'string') return;
    const enclosing = constSpecs;
    if (scopeFor.has(node)) constSpecs = scopeView(scopeFor.get(node));
    if (!skipExec.has(node) && (node.type === 'Literal' || node.type === 'TemplateLiteral' || node.type === 'BinaryExpression' || node.type === 'CallExpression')) {
      const candidate = execCandidate(node, constSpecs);
      if (candidate !== null) { for (const spec of execCandidates(candidate)) execSet.add(spec); noteChildCandidate(candidate); }
    }
    if (node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') {
      if (node.source) skipExec.add(node.source);
      const value = literal(node.source); if (value !== null) { specs.push(value); if (CHILD_RUNTIME_MODULES.has(value)) requiresChildRuntime = true; }
    }
    if (node.type === 'ImportExpression') {
      skipExec.add(node.source);
      const value = literal(node.source);
      if (value !== null) specs.push(value);
      else dynamicCount += 1;
    }
    if (node.type === 'CallExpression') {
      // Split seam: a LITERAL X.__require('x') is an edge on main; a non-literal one is only a proven forwardedArgumentSites candidate.
      const isSeamLiteral = node.callee.type === 'MemberExpression' && !node.callee.computed && node.callee.property.type === 'Identifier' && node.callee.property.name === '__require' && Boolean(node.arguments[0]) && requireSpecifier(node.arguments[0]) !== null;
      const isRequire = (node.callee.type === 'Identifier' && node.callee.name === 'require') || isSeamLiteral;
      const isResolve = node.callee.type === 'MemberExpression' && node.callee.property.type === 'Identifier' && node.callee.property.name === 'resolve' && ((node.callee.object.type === 'Identifier' && node.callee.object.name === 'require') || (node.callee.object.type === 'MemberExpression' && !node.callee.object.computed && node.callee.object.property.name === '__require'));
      if ((isRequire || isResolve || isReadFileCallee(node.callee)) && node.arguments[0]) skipExec.add(node.arguments[0]);
      // v19: the ENTRY-anchored seam resolve in a read argument (`fs.readFileSync(S.__require.resolve('x'))`); proved at assembly (tools/forwarded-require-sites.js#applyForwardedReadEdges).
      const forwardedReadSeam = isResolve && readArguments.has(node) && node.callee.object.type !== 'Identifier' && node.arguments.length === 1 && requireSpecifier(node.arguments[0]) !== null;
      if (forwardedAliasCall(node)) forwardedArgumentSites.push({ line: lineOf(source, node.start) });
      if (isRequire || isResolve) { const value = requireSpecifier(node.arguments[0]); if (value !== null) { if (!forwardedReadSeam) specs.push(value); if (CHILD_RUNTIME_MODULES.has(value)) requiresChildRuntime = true; } else dynamicCount += 1; } else if (logicalRead().isLogicalReadCallee(node.callee) && literalNode(node.arguments[0]) !== null) { const entry = literalNode(node.arguments[0]); if (entry !== null && fromRelPath) { skipExec.add(node.arguments[0]); readSpecs.push(logicalRead().logicalReadSpec(entry, fromRelPath)); logicalReads.push(entry); } }
      else if (isReadFileCallee(node.callee) || logicalRead().isLogicalReadCallee(node.callee)) {
        if (node.arguments[0]) readArguments.add(node.arguments[0]);
        skipExec.add(node.arguments[0]);
        logicalRead().recordSourceRead(node.arguments[0], {
          source, fromRelPath, scope: constSpecs, resolve: resolveSpecNode, classify: classifyBase,
          logical: logicalRead().isLogicalReadCallee(node.callee), isSourceLike, lineOf,
        }, { readSpecs, logicalReads, undeclaredSourceReads, unknownBaseReads });
      }
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value.type === 'string') visit(value);
    }
    constSpecs = enclosing;
  }
  visit(ast);
  // The child-entry candidates are only meaningful for a module that actually obtains
  // fork/spawn/Worker from child_process or worker_threads (an unrelated module's
  // literals stay invisible, exactly as before this change).
  return {
    specs, readSpecs, execSpecs: [...execSet], dynamicCount, undeclaredSourceReads, unknownBaseReads,
    logicalReads: [...new Set(logicalReads)], forwardedArgumentSites,
    childSpecs: requiresChildRuntime ? [...childSet] : [],
  };
}

// Retained for callers that used the earlier module-only-parse API directly
// (module.exports compatibility only; buildGraph itself now calls parseFile).
function extractRequiresAst(source) {
  const result = parseFile('<inline>', source);
  return { specs: result.edges, dynamicCount: result.dynamicCount, error: result.scanError || undefined };
}

// Splits a comma-separated argument list, respecting one level of nested
// parens (good enough for the `path.join(__dirname, a, b)` shape we match).
function splitTopLevelArgs(s) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (const ch of s) {
    if (ch === '(' || ch === '[') depth += 1;
    if (ch === ')' || ch === ']') depth -= 1;
    if (ch === ',' && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim().length) out.push(cur);
  return out;
}

// ---------------------------------------------------------------------------
// Specifier resolution
// ---------------------------------------------------------------------------

function candidateExists(base) {
  for (const ext of RESOLVE_EXTENSIONS) {
    const p = base + ext;
    if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
  }
  const indexBase = path.join(base, 'index');
  for (const ext of ['.js', '.mjs', '.cjs', '.json']) {
    const p = indexBase + ext;
    if (fs.existsSync(p)) return p;
  }
  return null;
}

// Resolves `spec` as seen from `fromAbs` to an absolute file path under
// rootDir, or null if it's unresolvable in-tree (node_modules, a bare package
// specifier that isn't one of the four roots, or a target outside rootDir).
function resolveSpecifier(fromAbs, spec, rootDir, roots) {
  let base;
  if (spec.startsWith('.')) {
    base = path.resolve(path.dirname(fromAbs), spec);
  } else if (spec.startsWith('/')) {
    return null; // absolute filesystem path -- not a project-relative dependency
  } else if (spec.startsWith('@memda/') && fs.existsSync(path.join(rootDir, 'packages', spec.split('/')[1] || '', 'package.json'))) {
    // workspace package name -> packages/<pkg>/<sub> (the same file the relative form named)
    const [, pkg, ...sub] = spec.split('/');
    base = path.join(rootDir, 'packages', pkg, ...sub);
  } else {
    const rootHit = roots.find((r) => spec === r || spec.startsWith(r + '/'));
    if (!rootHit) return null; // node_modules / external package specifier
    base = path.resolve(rootDir, spec);
  }
  const resolved = candidateExists(base);
  if (!resolved) return null;
  const rel = path.relative(rootDir, resolved);
  if (rel.startsWith('..')) return null; // escaped rootDir -- not part of the graph
  return resolved;
}

// ---------------------------------------------------------------------------
// Graph construction
// ---------------------------------------------------------------------------

// buildFileRecord(f, blobSha, rootDir) -> { blobSha, specs: string[], readSpecs: string[], declaredInputGlobs: string[], dynamicCount, scanError }
// A per-file PARSE-ONLY record: `specs` are the raw, unresolved require/import
// module specifiers parseFile found (exactly parseFile's own `edges` field,
// kept under a less confusing name here); `readSpecs` are the raw, unresolved
// source-text read (fs.readFileSync/readFile) specifiers, kept SEPARATE (a
// read must resolve into its own terminal edge map, never merge
// into `specs`, or it becomes transitively followable through the read
// target's own requires). Resolution against the filesystem is
// deliberately NOT cached -- a specifier's resolution can change while the
// requiring file's own bytes (and therefore blobSha) do not. A blobSha hit
// skips parsing only; assembly redoes resolution against the current tree.
//
// `declaredInputGlobs` (v13) is the file's `// @test-inputs:` header, read
// here by the SAME parser the result cache uses and stored REPO-RELATIVE (so a
// record cached by one worktree is valid in another). Expansion into read edges
// is not cached: expandDeclaredInputEdges runs on every assembly.
function buildFileRecord(f, blobSha, rootDir) {
  let source;
  let contentBlobSha;
  try {
    const bytes = fs.readFileSync(f.absPath);
    contentBlobSha = crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    source = bytes.toString('utf8');
  } catch (error) {
    return { blobSha: blobSha ?? null, contentBlobSha: null, specs: [], readSpecs: [], declaredInputGlobs: [], logicalReads: [], forwardedArgumentSites: [], execSpecs: [], childSpecs: [], dynamicCount: 0, undeclaredSourceReads: [], unknownBaseReads: [], scanError: String(error.code || error.message) };
  }
  const { edges: specs, readEdges: readSpecs, execEdges: execSpecs, childSpecs, dynamicCount, undeclaredSourceReads, unknownBaseReads, logicalReads, forwardedArgumentSites, scanError } = parseFile(f.relPath, source);
  if (scanError) return { blobSha: blobSha ?? null, contentBlobSha, specs: [], readSpecs: [], declaredInputGlobs: [], logicalReads: [], forwardedArgumentSites: [], execSpecs: [], childSpecs: [], dynamicCount: 0, undeclaredSourceReads: [], unknownBaseReads: [], scanError };
  const declaredInputGlobs = declaredInputGlobsFor(f.absPath, source, rootDir);
  return { blobSha: blobSha ?? null, contentBlobSha, specs, readSpecs, declaredInputGlobs, logicalReads, forwardedArgumentSites, execSpecs, childSpecs, dynamicCount, undeclaredSourceReads, unknownBaseReads, scanError: null };
}

// assembleGraphFromRecords(files, records, rootDir, roots) -> { edges, reverse, dynamicCounts, scanErrors, readEdges, readReverse }
// Rebuilds the graph shape from a relPath -> record map: resolves every
// record's raw `specs`/`readSpecs` against the CURRENT filesystem
// (rootDir/roots) every time, so a cache-hit record's edges are exactly as
// fresh as a freshly parsed one -- no acorn parse either way, just
// resolveSpecifier's fs checks.
//
// `edges`/`reverse` carry ONLY require/import edges -- unchanged from before
// source-text reads existed. `readEdges`/`readReverse` (reader -> Set<target>,
// target -> Set<reader>) are the SEPARATE pair for text-read edges, which
// walkRequires documents as TERMINAL: readReverse is consulted for the
// originally changed file only, never for a node discovered during the BFS.
// Forwarded require ARGUMENT counts: raw candidates ride the parse record, the PROOF runs on every
// assembly from the current manifest/entry/fragment bytes (tools/forwarded-require-sites.js), so an
// ownership- or entry-only change moves the count without a reparse and nothing stale is remembered.
// The prover is required LAZILY: the gate's synthetic fixture trees copy this file without every
// tools/ sibling, and a tree with no split metadata has nothing to prove. A tree that DOES carry split
// metadata while the prover is missing is a broken checkout and fails loudly rather than silently
// dropping counts a declaration row depends on.
function forwardedLib(rootDir) {
  try {
    return require('./forwarded-require-sites');
  } catch (error) {
    if (!fs.existsSync(path.join(rootDir, 'lint', 'split-manifests'))) return null;
    throw new Error(`tools/forwarded-require-sites.js is required to prove the split-file seam: ${error.message}`);
  }
}

function forwardedCounts(rootDir, files, records) {
  const candidates = files.filter((file) => (records[file.relPath]?.forwardedArgumentSites || []).length > 0).map((file) => file.relPath);
  if (!candidates.length) return new Map();
  const lib = forwardedLib(rootDir);
  if (!lib) return new Map();
  return lib.qualifiedForwardedCounts({ root: rootDir, candidates, rawCounts: new Map(candidates.map((rel) => [rel, records[rel].forwardedArgumentSites.length])) });
}

function assembleGraphFromRecords(files, records, rootDir, roots) {
  const edges = new Map();
  const reverse = new Map();
  const dynamicCounts = new Map();
  const undeclaredSourceReads = new Map();
  const unknownBaseReads = new Map();
  const scanErrors = new Map();
  const readEdges = new Map();
  const readReverse = new Map();
  const execEdges = new Map();
  const execReverse = new Map();
  const { childEdges, childReverse } = children().assembleChildEdges(files.map((f) => [f, records[f.relPath]]), rootDir);

  for (const f of files) {
    if (!edges.has(f.relPath)) edges.set(f.relPath, new Set());
    if (!reverse.has(f.relPath)) reverse.set(f.relPath, new Set());
  }

  for (const f of files) {
    const record = records[f.relPath];
    if (!record) continue; // no record for a discovered file is a caller bug, never a silent skip in practice
    if (record.scanError) { scanErrors.set(f.relPath, record.scanError); continue; }
    if (record.dynamicCount > 0) dynamicCounts.set(f.relPath, record.dynamicCount);
    if (record.undeclaredSourceReads && record.undeclaredSourceReads.length) undeclaredSourceReads.set(f.relPath, record.undeclaredSourceReads);
    if (record.unknownBaseReads && record.unknownBaseReads.length) unknownBaseReads.set(f.relPath, record.unknownBaseReads);
    const seenTargets = new Set(); // require cycles within one file: visited set per edge insert
    for (const spec of record.specs) {
      const resolvedAbs = resolveSpecifier(f.absPath, spec, rootDir, roots);
      if (!resolvedAbs) continue;
      const resolvedRel = toPosix(path.relative(rootDir, resolvedAbs));
      if (resolvedRel === f.relPath) continue; // self-require (rare, but not a graph edge)
      if (seenTargets.has(resolvedRel)) continue;
      seenTargets.add(resolvedRel);
      edges.get(f.relPath).add(resolvedRel);
      if (!reverse.has(resolvedRel)) reverse.set(resolvedRel, new Set());
      reverse.get(resolvedRel).add(f.relPath);
      if (!edges.has(resolvedRel)) edges.set(resolvedRel, new Set());
    }
    const seenReadTargets = new Set();
    for (const spec of record.readSpecs || []) {
      const resolvedAbs = resolveSpecifier(f.absPath, spec, rootDir, roots);
      if (!resolvedAbs) continue;
      const resolvedRel = toPosix(path.relative(rootDir, resolvedAbs));
      if (resolvedRel === f.relPath) continue; // self-read, not a graph edge
      if (seenReadTargets.has(resolvedRel)) continue;
      seenReadTargets.add(resolvedRel);
      if (!readEdges.has(f.relPath)) readEdges.set(f.relPath, new Set());
      readEdges.get(f.relPath).add(resolvedRel);
      if (!readReverse.has(resolvedRel)) readReverse.set(resolvedRel, new Set());
      readReverse.get(resolvedRel).add(f.relPath);
    }
    const seenExecTargets = new Set();
    for (const spec of record.execSpecs || []) {
      const resolvedRel = children().resolveExecSpec(f, spec, rootDir);
      if (!resolvedRel || resolvedRel === f.relPath || seenExecTargets.has(resolvedRel)) continue;
      seenExecTargets.add(resolvedRel);
      if (!execEdges.has(f.relPath)) execEdges.set(f.relPath, new Set());
      execEdges.get(f.relPath).add(resolvedRel);
      if (!execReverse.has(resolvedRel)) execReverse.set(resolvedRel, new Set());
      execReverse.get(resolvedRel).add(f.relPath);
    }
  }

  // One graph, one proof pass: a non-literal operand names no target, so these merge into
  // dynamicCounts ONLY -- never into specs/readSpecs, where an edge would have to be invented.
  for (const [rel, count] of forwardedCounts(rootDir, files, records)) dynamicCounts.set(rel, (dynamicCounts.get(rel) || 0) + count);

  const graph = { edges, reverse, dynamicCounts, undeclaredSourceReads, unknownBaseReads, scanErrors, readEdges, readReverse, execEdges, execReverse, childEdges, childReverse };
  // v19: the read-argument seam resolve (`fs.readFileSync(S.__require.resolve('x'))`) is the ENTRY's
  // own require, so its edge is proved and resolved against the CURRENT manifest/entry bytes here --
  // never against the fragment the statement landed in (tools/forwarded-require-sites.js).
  const seamLib = forwardedLib(rootDir);
  return seamLib ? seamLib.applyForwardedReadEdges({ root: rootDir, files, records, graph, resolveSpecifier, roots }) : graph;
}

// declaredInputTrackedPaths(rootDir) -> { paths } | { error }
// The tracked-path set a `// @test-inputs:` glob is expanded against: exactly
// the universe tools/test-input-digest.js's declaredTestInputShas expands its own
// header against (blobShaMap -- Git's index plus nonignored untracked files), so
// the selector can never be weaker than the result cache that gates re-runs. A
// hidden TRACKED file (.node-version) is a legitimate target and the graph's
// parse-oriented walker, which skips dot-paths, would miss it -- hence the Git
// index first. In a synthetic/never-Git world blobShaMap throws and the graph's
// own discovery owner (listRootFiles with '.') still defines the universe.
function declaredInputTrackedPaths(rootDir) {
  try {
    return { paths: [...sourceDigestLib().blobShaMap(rootDir).keys()] };
  } catch {
    // handled: no Git index or no git executable here -- fall through to the walker
    try {
      return { paths: listRootFiles(rootDir, ['.']).map((file) => file.relPath) };
    } catch (walkError) {
      return { error: String(walkError.code || walkError.message) };
    }
  }
}

// expandDeclaredInputEdges(graph, files, records, rootDir, trackedFiles) -> graph
// Turns every record's `declaredInputGlobs` (v13) into READ edges: the
// declaring file is added to readEdges[declaring] and readReverse[matched], the
// same terminal pair static fs reads populate, so selectTests seeds its BFS
// with the declaring file when a declared input changes and then follows the
// ordinary require-reverse edges (declared edges are terminal exactly like
// resolved read edges -- readReverse is still consulted only for the originally
// changed file).
//
// Matching is globRe, the matcher declaredTestInputShas expands its globs with
// (it calls graphLib.globRe), against declaredInputTrackedPaths(rootDir).
// `trackedFiles` lets a caller that already holds that universe
// (loadOrBuildGraph's own blob map) hand it over instead of re-deriving it.
//
// A declaration that matches nothing is never silent: it is recorded in
// graph.scanErrors, which the planner already turns into a widened fallback --
// the selector must not be weaker than the result cache, which throws on the
// same condition. An unreadable inventory is reported the same way rather than
// throwing or silently under-selecting. The graph is mutated in place (its
// readEdges/readReverse/scanErrors maps are freshly built by
// assembleGraphFromRecords on this same call) and returned.
function expandDeclaredInputEdges(graph, files, records, rootDir, trackedFiles) {
  const declaring = files.filter((f) => (records[f.relPath]?.declaredInputGlobs || []).length > 0);
  if (!declaring.length) return graph;
  let tracked = trackedFiles;
  if (!tracked) {
    const resolved = declaredInputTrackedPaths(rootDir);
    if (resolved.error) {
      for (const f of declaring) graph.scanErrors.set(f.relPath, `declared input inventory unavailable: ${resolved.error}`);
      return graph;
    }
    tracked = resolved.paths;
  }
  for (const f of declaring) {
    for (const glob of records[f.relPath].declaredInputGlobs) {
      const re = globRe(glob);
      let matched = false;
      for (const relPath of tracked) {
        if (!re.test(relPath)) continue;
        matched = true;
        if (relPath === f.relPath) continue; // a self-declaration is not an edge
        if (!graph.readEdges.has(f.relPath)) graph.readEdges.set(f.relPath, new Set());
        graph.readEdges.get(f.relPath).add(relPath);
        if (!graph.readReverse.has(relPath)) graph.readReverse.set(relPath, new Set());
        graph.readReverse.get(relPath).add(f.relPath);
      }
      if (!matched) {
        const prior = graph.scanErrors.get(f.relPath);
        graph.scanErrors.set(f.relPath, prior ? `${prior}; declared input not found: ${glob}` : `declared input not found: ${glob}`);
      }
    }
  }
  return graph;
}

// buildGraph(rootDir, { roots }) -> { edges, reverse, dynamicCounts }
// edges: Map<relFile, Set<relFile>>   -- relFile statically requires each entry
// reverse: Map<relFile, Set<relFile>> -- relFile is required by each entry
// dynamicCounts: Map<relFile, number> -- non-literal require() call sites, per file
function buildGraph(rootDir, { roots = DEFAULT_ROOTS } = {}) {
  const files = listRootFiles(rootDir, roots).filter((f) => JS_EXTENSIONS.includes(path.extname(f.absPath)));
  const records = {};
  for (const f of files) records[f.relPath] = buildFileRecord(f, null, rootDir);
  return logicalRead().expandLogicalReadEdges(expandDeclaredInputEdges(assembleGraphFromRecords(files, records, rootDir, roots), files, records, rootDir), files, records, rootDir);
}
// @a4-epilogue-begin
srv.$provide({
  get stripComments() { return stripComments; }, get extractRequires() { return extractRequires; },
  get parseFile() { return parseFile; }, get resolveSpecNode() { return resolveSpecNode; },
  get isSourceLike() { return isSourceLike; }, get analyzeScopes() { return analyzeScopes; },
  get collectConstSpecs() { return collectConstSpecs; },
  get extractRequiresAst() { return extractRequiresAst; }, get resolveSpecifier() { return resolveSpecifier; },
  get buildFileRecord() { return buildFileRecord; },
  get assembleGraphFromRecords() { return assembleGraphFromRecords; },
  get expandDeclaredInputEdges() { return expandDeclaredInputEdges; }, get buildGraph() { return buildGraph; },
}, 'fffffffffffff');
}; // @a4-epilogue-end
