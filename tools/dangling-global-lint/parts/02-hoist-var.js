'use strict';
// @test-inputs: ../../../packages/ctm/public/index.html
const S = require('../state');
const preadJson = require('./01-read-json');
const fs = require('node:fs');
const path = require('node:path');



// ---------------------------------------------------------------------------
// Server regime: per-file CommonJS scope resolution
// ---------------------------------------------------------------------------
//
// Ported from a validated evidence probe with three deliberate differences:
//   1. `sourceType: 'script'` only (a server file that needs `module` is not this regime), and a
//      parse failure is a tool failure (exit 2), not a skipped file.
//   2. `with` / direct `eval` make a file unanalyzable -> exit 2 (none exist in the tree today).
//   3. page-context callbacks are RESOLVED against the browser builtins + the client tree's
//      declarations instead of being reported as false positives; `arguments` is a non-arrow
//      function binding rather than a global.

function newScope(parent, kind) {
  return { parent, kind, names: new Set() };
}

function declareName(scope, name) {
  if (name) scope.names.add(name);
}

function scopeResolves(scope, name) {
  for (let s = scope; s; s = s.parent) {
    if (s.names.has(name)) return true;
  }
  return false;
}

function nearestFunctionScope(scope) {
  let s = scope;
  while (s && s.kind !== 'function') s = s.parent;
  return s;
}

// Binding positions of a pattern (declaration side): Identifier, and every nested name of a
// destructuring pattern, with a default value's LEFT side.
function declarePatternNames(node, scope) {
  if (!node) return;
  switch (node.type) {
    case 'Identifier': declareName(scope, node.name); break;
    case 'AssignmentPattern': declarePatternNames(node.left, scope); break;
    case 'RestElement': declarePatternNames(node.argument, scope); break;
    case 'ArrayPattern': for (const el of node.elements) declarePatternNames(el, scope); break;
    case 'ObjectPattern':
      for (const p of node.properties) {
        if (p.type === 'RestElement') declarePatternNames(p.argument, scope);
        else declarePatternNames(p.value, scope);
      }
      break;
    default: break;
  }
}

// `var` is hoisted to the nearest FUNCTION scope; a nested function/class boundary stops
// the walk, and the declaration's initializer is visited as an ordinary expression subtree.
function hoistVarDeclarations(node, fnScope) {
  if (!node || typeof node.type !== 'string') return;
  switch (node.type) {
    case 'FunctionDeclaration': case 'FunctionExpression':
    case 'ArrowFunctionExpression': case 'ClassDeclaration': case 'ClassExpression':
      return;
    case 'VariableDeclaration':
      if (node.kind === 'var') {
        for (const d of node.declarations) declarePatternNames(d.id, fnScope);
      }
      for (const d of node.declarations) hoistVarDeclarations(d.init, fnScope);
      return;
    default:
      for (const key of Object.keys(node)) {
        if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'parent') continue;
        const value = node[key];
        if (Array.isArray(value)) {
          for (const item of value) if (item && typeof item.type === 'string') hoistVarDeclarations(item, fnScope);
        } else if (value && typeof value.type === 'string') {
          hoistVarDeclarations(value, fnScope);
        }
      }
  }
}

function hoistVarDeclarationsInBody(statements, fnScope) {
  for (const stmt of statements) hoistVarDeclarations(stmt, fnScope);
}

// Function declarations (hoisted with value), class declarations and let/const of ONE statement
// list, declared into their ES2015 scope: functions/classes/let/const in blocks belong to the
// BLOCK (a block-level function declaration is scoped to its block), `var` to the function.
function predeclareStatementLexicals(statements, scope, fnScope) {
  for (const stmt of statements) {
    if (!stmt) continue;
    if (stmt.type === 'FunctionDeclaration') declareName(scope, stmt.id && stmt.id.name);
    else if (stmt.type === 'ClassDeclaration') declareName(scope, stmt.id && stmt.id.name);
    else if (stmt.type === 'VariableDeclaration') {
      for (const d of stmt.declarations) {
        if (stmt.kind === 'var') declarePatternNames(d.id, fnScope);
        else declarePatternNames(d.id, scope);
      }
    }
  }
}

// The property name of a call callee, when it is a page-context name. Handles the plain
// `page.evaluate(...)` form and the computed form this repo actually uses,
// `page[cond ? 'evaluateHandle' : 'evaluate'](...)`.
function pageContextCalleeName(callee) {
  if (!callee || callee.type !== 'MemberExpression') return null;
  const names = [];
  if (!callee.computed && callee.property && callee.property.type === 'Identifier') {
    names.push(callee.property.name);
  } else if (callee.computed && callee.property) {
    const prop = callee.property;
    if (prop.type === 'Literal') names.push(String(prop.value));
    else if (prop.type === 'ConditionalExpression') {
      for (const branch of [prop.consequent, prop.alternate]) {
        if (branch && branch.type === 'Literal') names.push(String(branch.value));
      }
    }
  }
  return names.find((n) => S.PAGE_CONTEXT_CALLEES.has(n)) || null;
}

// The names a condition proves defined when it is true: `typeof X === '<not undefined>'`,
// `typeof X !== 'undefined'` (either operand order, == / != too), and `a && b` of those.
function typeofGuardedNames(test, out = new Set()) {
  if (!test) return out;
  if (test.type === 'LogicalExpression' && test.operator === '&&') {
    typeofGuardedNames(test.left, out);
    typeofGuardedNames(test.right, out);
    return out;
  }
  if (test.type !== 'BinaryExpression' || !['===', '==', '!==', '!='].includes(test.operator)) return out;
  const isTypeof = (n) => n && n.type === 'UnaryExpression' && n.operator === 'typeof' && n.argument.type === 'Identifier';
  const [probe, literal] = isTypeof(test.left) ? [test.left, test.right] : [test.right, test.left];
  if (!isTypeof(probe) || !literal || literal.type !== 'Literal' || typeof literal.value !== 'string') return out;
  const equality = test.operator === '===' || test.operator === '==';
  if (equality ? literal.value !== 'undefined' : literal.value === 'undefined') out.add(probe.argument.name);
  return out;
}

function withTypeofGuards(ctx, test) {
  const names = typeofGuardedNames(test);
  if (!names.size) return ctx;
  return { ...ctx, guardedNames: new Set([...(ctx.guardedNames || []), ...names]) };
}

// -> { refs: [{ name, line, col, inTry, pageContext, typeofGuard, fnChain }], unanalyzable }
// `unanalyzable` is non-null when the file contains `with` or a direct `eval(...)` call: the
// free-identifier question has no sound static answer there, so the caller fails closed (exit 2).
function collectFreeIdentifiers(ast) {
  const refs = [];
  let unanalyzable = null;

  function addRef(node, scope, ctx) {
    if (scopeResolves(scope, node.name)) return;
    refs.push({
      name: node.name,
      line: node.loc.start.line,
      col: node.loc.start.column + 1,
      inTry: !!ctx.inTry,
      pageContext: !!ctx.pageContext,
      typeofGuard: !!ctx.typeofGuard || !!(ctx.guardedNames && ctx.guardedNames.has(node.name)),
      fnChain: ctx.fnChain,
    });
  }

  // Expression-position sub-nodes of a binding pattern: default values and computed keys.
  function walkPatternExpressions(node, scope, ctx) {
    if (!node) return;
    switch (node.type) {
      case 'AssignmentPattern': walkPatternExpressions(node.left, scope, ctx); visit(node.right, scope, ctx); break;
      case 'RestElement': walkPatternExpressions(node.argument, scope, ctx); break;
      case 'ArrayPattern': for (const el of node.elements) walkPatternExpressions(el, scope, ctx); break;
      case 'ObjectPattern':
        for (const p of node.properties) {
          if (p.type === 'RestElement') walkPatternExpressions(p.argument, scope, ctx);
          else {
            if (p.computed) visit(p.key, scope, ctx);
            walkPatternExpressions(p.value, scope, ctx);
          }
        }
        break;
      default: break;
    }
  }

  // Destructuring ASSIGNMENT (`[a, b] = x`, `for ({a} of xs)`): every name is a reference.
  function walkReferencePattern(node, scope, ctx) {
    if (!node) return;
    switch (node.type) {
      case 'Identifier': addRef(node, scope, ctx); break;
      case 'AssignmentPattern': walkReferencePattern(node.left, scope, ctx); visit(node.right, scope, ctx); break;
      case 'RestElement': walkReferencePattern(node.argument, scope, ctx); break;
      case 'ArrayPattern': for (const el of node.elements) walkReferencePattern(el, scope, ctx); break;
      case 'ObjectPattern':
        for (const p of node.properties) {
          if (p.type === 'RestElement') walkReferencePattern(p.argument, scope, ctx);
          else {
            if (p.computed) visit(p.key, scope, ctx);
            walkReferencePattern(p.value, scope, ctx);
          }
        }
        break;
      default: visit(node, scope, ctx);
    }
  }

  function visitFunctionLike(node, scope, ctx) {
    const fn = newScope(scope, 'function');
    const isArrow = node.type === 'ArrowFunctionExpression';
    // A DECLARATION is bound in the enclosing scope (already predeclared); only a named
    // function EXPRESSION binds its own name inside its own body (recursion).
    if (node.type === 'FunctionDeclaration') declareName(scope, node.id && node.id.name);
    else if (node.id) declareName(fn, node.id.name);
    if (!isArrow) declareName(fn, 'arguments');
    const label = (node.id && node.id.name) || (isArrow ? '(arrow)' : '(fn)');
    const fnCtx = { ...ctx, fnChain: [...ctx.fnChain, `${label}@${node.loc.start.line}`], typeofGuard: false };
    for (const p of node.params) declarePatternNames(p, fn);
    for (const p of node.params) walkPatternExpressions(p, fn, fnCtx);
    if (node.body && node.body.type === 'BlockStatement') {
      hoistVarDeclarationsInBody(node.body.body, fn);
      predeclareStatementLexicals(node.body.body, fn, fn);
      for (const st of node.body.body) visit(st, fn, fnCtx);
    } else if (node.body) {
      visit(node.body, fn, fnCtx); // concise arrow body
    }
  }

  function visit(node, scope, ctx) {
    if (!node || typeof node.type !== 'string') return;

    switch (node.type) {
      case 'Program': {
        const s = newScope(null, 'function');
        for (const name of S.CJS_WRAPPER_GLOBALS) declareName(s, name);
        hoistVarDeclarationsInBody(node.body, s);
        predeclareStatementLexicals(node.body, s, s);
        for (const st of node.body) visit(st, s, ctx);
        return;
      }

      case 'WithStatement':
        if (!unanalyzable) unanalyzable = { kind: 'with', line: node.loc.start.line };
        visit(node.object, scope, ctx);
        return; // its body's names resolve to nothing we can see; the file is failed closed

      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        visitFunctionLike(node, scope, ctx);
        return;

      case 'BlockStatement': {
        const s = newScope(scope, 'block');
        const fn = nearestFunctionScope(scope) || scope;
        hoistVarDeclarationsInBody(node.body, fn);
        predeclareStatementLexicals(node.body, s, fn);
        for (const st of node.body) visit(st, s, ctx);
        return;
      }

      case 'CatchClause': {
        const s = newScope(scope, 'block');
        if (node.param) {
          declarePatternNames(node.param, s); // `catch {}` (optional binding) declares nothing
          walkPatternExpressions(node.param, s, ctx);
        }
        visit(node.body, s, ctx);
        return;
      }

      case 'ForStatement':
      case 'ForInStatement':
      case 'ForOfStatement': {
        const s = newScope(scope, 'block');
        const fn = nearestFunctionScope(scope) || scope;
        const init = node.init || node.left;
        if (init && init.type === 'VariableDeclaration') {
          for (const d of init.declarations) {
            if (init.kind === 'var') declarePatternNames(d.id, fn);
            else declarePatternNames(d.id, s);
          }
          for (const d of init.declarations) {
            walkPatternExpressions(d.id, s, ctx);
            if (d.init) visit(d.init, s, ctx);
          }
        } else if (init && (init.type === 'Identifier' || init.type.endsWith('Pattern'))) {
          walkReferencePattern(init, s, ctx); // `for (x of ...)` -- a reference, not a binding
        } else if (init) {
          visit(init, s, ctx);
        }
        visit(node.test, s, ctx);
        visit(node.update, s, ctx);
        visit(node.right, s, ctx);
        visit(node.body, s, ctx);
        return;
      }

      case 'SwitchStatement': {
        visit(node.discriminant, scope, ctx);
        const s = newScope(scope, 'block');
        const all = [];
        for (const c of node.cases) {
          if (c.consequent) for (const st of c.consequent) all.push(st);
        }
        predeclareStatementLexicals(all, s, nearestFunctionScope(scope) || scope);
        for (const c of node.cases) {
          if (c.test) visit(c.test, s, ctx);
          for (const st of c.consequent) visit(st, s, ctx);
        }
        return;
      }

      case 'StaticBlock': {
        const s = newScope(scope, 'block');
        predeclareStatementLexicals(node.body, s, nearestFunctionScope(scope) || scope);
        for (const st of node.body) visit(st, s, ctx);
        return;
      }

      case 'VariableDeclaration':
        for (const d of node.declarations) {
          walkPatternExpressions(d.id, scope, ctx);
          if (d.init) visit(d.init, scope, ctx);
        }
        return;

      case 'ClassDeclaration':
        declareName(scope, node.id && node.id.name);
        if (node.superClass) visit(node.superClass, scope, ctx);
        visit(node.body, scope, ctx);
        return;

      case 'ClassExpression': {
        // Self-binding is the class expression's OWN scope only.
        const s = node.id ? newScope(scope, 'block') : scope;
        declareName(s, node.id && node.id.name);
        if (node.superClass) visit(node.superClass, s, ctx);
        visit(node.body, s, ctx);
        return;
      }

      case 'ClassBody':
        for (const member of node.body) visit(member, scope, ctx);
        return;

      case 'MethodDefinition':
      case 'PropertyDefinition':
        if (node.computed) visit(node.key, scope, ctx); // a member NAME is not a reference
        if (node.value) visit(node.value, scope, ctx);
        return;

      case 'Property': // object literal member; shorthand `{ x }` visits its value Identifier
        if (node.computed) visit(node.key, scope, ctx);
        visit(node.value, scope, ctx);
        return;

      case 'CallExpression': {
        if (node.callee && node.callee.type === 'Identifier' && node.callee.name === 'eval') {
          if (!unanalyzable) unanalyzable = { kind: 'eval', line: node.loc.start.line };
        }
        const pageName = pageContextCalleeName(node.callee);
        const first = node.arguments[0];
        const pageFn = !!pageName && first
          && (first.type === 'FunctionExpression' || first.type === 'ArrowFunctionExpression');
        visit(node.callee, scope, ctx);
        node.arguments.forEach((arg, index) => {
          if (pageFn && index === 0) visit(arg, scope, { ...ctx, pageContext: true });
          else visit(arg, scope, ctx);
        });
        return;
      }

      case 'MemberExpression':
        visit(node.object, scope, ctx);
        if (node.computed) visit(node.property, scope, ctx);
        return;

      case 'AssignmentExpression': {
        const left = node.left;
        if (left.type === 'Identifier') addRef(left, scope, ctx); // sloppy-mode global leak, reported
        else if (left.type === 'MemberExpression') visit(left, scope, ctx);
        else walkReferencePattern(left, scope, ctx);
        visit(node.right, scope, ctx);
        return;
      }

      case 'UpdateExpression':
        if (node.argument.type === 'Identifier') addRef(node.argument, scope, ctx);
        else visit(node.argument, scope, ctx);
        return;

      case 'UnaryExpression':
        // `typeof x` on an undeclared name is legitimately safe -- never reported.
        if (node.operator === 'typeof' && node.argument.type === 'Identifier') {
          addRef(node.argument, scope, { ...ctx, typeofGuard: true });
        } else {
          visit(node.argument, scope, ctx);
        }
        return;

      case 'TryStatement':
        visit(node.block, scope, { ...ctx, inTry: true });
        if (node.handler) visit(node.handler, scope, { ...ctx, inTry: true });
        if (node.finalizer) visit(node.finalizer, scope, { ...ctx, inTry: true });
        return;

      case 'LabeledStatement':
        visit(node.body, scope, ctx);
        return; // the label itself is not a variable

      // `typeof X === 'function' ? X() : null` and `typeof X !== 'undefined' && X()`: the branch
      // that runs only when the guard holds may use X. Only that branch, only that name.
      case 'ConditionalExpression':
        visit(node.test, scope, ctx);
        visit(node.consequent, scope, withTypeofGuards(ctx, node.test));
        visit(node.alternate, scope, ctx);
        return;

      case 'LogicalExpression':
        visit(node.left, scope, ctx);
        visit(node.right, scope, node.operator === '&&' ? withTypeofGuards(ctx, node.left) : ctx);
        return;

      case 'BreakStatement':
      case 'ContinueStatement':
      case 'MetaProperty':
        return;

      case 'Identifier':
        addRef(node, scope, ctx);
        return;

      default:
        break;
    }

    // Generic fallback: every other node type has no binding/label semantics of its own.
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'parent') continue;
      const value = node[key];
      if (Array.isArray(value)) {
        for (const item of value) if (item && typeof item.type === 'string') visit(item, scope, ctx);
      } else if (value && typeof value.type === 'string') {
        visit(value, scope, ctx);
      }
    }
  }

  visit(ast, null, { inTry: false, pageContext: false, typeofGuard: false, fnChain: [] });
  return { refs, unanalyzable };
}
function clientDeclaredNames() {
  if (S.clientDeclaredCache) return S.clientDeclaredCache;
  const declared = new Set();
  for (const file of preadJson.clientJsFiles()) {
    let code;
    try { code = fs.readFileSync(file, 'utf8'); } catch { continue; /* expected: unreadable client file, --client owns reporting */ }
    try {
      preadJson.collect(preadJson.parse(code), declared);
    } catch { /* expected: client parse error, reported by the --client pass */ }
  }
  let html = null;
  try { html = fs.readFileSync(path.join(S.CTM_ROOT, 'public', 'index.html'), 'utf8'); }
  catch { html = null; /* expected: a server-only tree has no public/index.html */ }
  if (html !== null) {
    for (const block of preadJson.extractInlineScripts(html)) {
      try {
        preadJson.collect(preadJson.parse(block.code), declared);
      } catch { /* expected: client parse error, reported by the --client pass */ }
    }
  }
  S.clientDeclaredCache = declared;
  return declared;
}

// lint/dangling-global-server-baseline.json: `{ version: 1, files: { "<rel>": { count, reason } } }`.
// A missing file is an EMPTY baseline (every floor is 0); anything unreadable or malformed is a
// tool failure -- never silently treated as empty.
function readServerBaseline() {
  if (!fs.existsSync(S.SERVER_BASELINE_PATH)) return { ok: true, exists: false, files: {} };
  let raw;
  try {
    raw = fs.readFileSync(S.SERVER_BASELINE_PATH, 'utf8');
  } catch (err) {
    return { ok: false, error: `cannot read ${path.relative(S.CTM_ROOT, S.SERVER_BASELINE_PATH)}: ${err.message}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { ok: false, error: `invalid JSON in ${path.relative(S.CTM_ROOT, S.SERVER_BASELINE_PATH)}: ${err.message}` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'baseline is not an object' };
  }
  if (parsed.version !== 1) return { ok: false, error: `unsupported baseline version: ${JSON.stringify(parsed.version)}` };
  if (!parsed.files || typeof parsed.files !== 'object' || Array.isArray(parsed.files)) {
    return { ok: false, error: 'baseline has no `files` object' };
  }
  for (const [rel, entry] of Object.entries(parsed.files)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)
      || !Number.isInteger(entry.count) || entry.count < 0) {
      return { ok: false, error: `baseline entry ${rel} has no non-negative integer \`count\`` };
    }
  }
  return { ok: true, exists: true, files: parsed.files };
}
function clientAllowedGlobals() {
  if (!S.clientAllowedGlobalsCache) S.clientAllowedGlobalsCache = new Set(preadJson.readJson(S.CLIENT_GLOBALS_PATH, { globals: [] }).globals || []);
  return S.clientAllowedGlobalsCache;
}

// One file = one scope. No tree-wide `declared` set is consulted here: that pooling IS the
// defect this resolver removed (a name declared in any sibling file hid a missing import).
// `browserGlobalsResolve` (specs regime): a browser builtin resolves anywhere in the file, because
// specs hand NAMED functions to page.evaluate by reference, which no call-site rule can see.
// -> { failure } | { hits, pageContextHits, referencesChecked }
function resolveFileReferences(file, rel, { allowSet, browserGlobalsResolve = false }) {
  let code;
  try {
    code = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return { failure: `${rel}: cannot read (${err.message})` };
  }
  let ast;
  try {
    ast = preadJson.parse(code); // sourceType 'script' -- a file that needs ESM is not this regime
  } catch (err) {
    return { failure: `${rel}: parse error: ${err.message}` };
  }
  const { refs, unanalyzable } = collectFreeIdentifiers(ast);
  if (unanalyzable) return { failure: `${rel}: unanalyzable (${unanalyzable.kind} at line ${unanalyzable.line})` };
  const hits = [];
  const pageContextHits = [];
  let referencesChecked = 0;
  for (const ref of refs) {
    referencesChecked += 1;
    if (ref.typeofGuard) continue; // `typeof undeclared` is safe by construction
    if (ref.pageContext) {
      // This function literal runs inside the Chrome page, not in this process.
      if (S.BROWSER_BUILTINS.has(ref.name) || S.NODE_BUILTINS.has(ref.name) || allowSet.has(ref.name)
        || clientDeclaredNames().has(ref.name) || clientAllowedGlobals().has(ref.name)) {
        pageContextHits.push(ref);
        continue;
      }
      hits.push(ref);
      continue;
    }
    if (S.NODE_GLOBAL_NAMES.has(ref.name)) continue;
    if (S.NODE_BUILTINS.has(ref.name)) continue;
    if (allowSet.has(ref.name)) continue;
    if (browserGlobalsResolve && S.BROWSER_BUILTINS.has(ref.name)) continue;
    hits.push(ref);
  }
  return { hits, pageContextHits, referencesChecked };
}

function runSpecs({ reportOnly }) {
  const allow = preadJson.readJson(S.SERVER_GLOBALS_PATH, { globals: [] });
  const allowSet = new Set(allow.globals || []);
  const root = path.join(S.CTM_ROOT, S.SPECS_ROOT_REL);
  const files = fs.existsSync(root) ? preadJson.walk(root, ['node_modules']).sort() : [];
  const toolFailures = [];
  const hits = [];
  let referencesChecked = 0;
  for (const file of files) {
    const rel = preadJson.relFromCtmRoot(file);
    const result = resolveFileReferences(file, rel, { allowSet, browserGlobalsResolve: true });
    if (result.failure) {
      toolFailures.push(result.failure);
      continue;
    }
    referencesChecked += result.referencesChecked;
    for (const hit of result.hits) hits.push({ rel, ...hit });
  }
  for (const msg of toolFailures) console.error(`[dangling-global-lint] --specs: FATAL: ${msg}`);
  if (reportOnly) {
    console.log(`[dangling-global-lint] --report --specs: ${files.length} file(s) scanned, `
      + `${referencesChecked} references checked, ${hits.length} unresolved.`);
    for (const hit of hits) console.log(`  UNRESOLVED ${hit.rel}:${hit.line} ${hit.name}`);
    return;
  }
  if (toolFailures.length) process.exit(2);
  if (hits.length) {
    for (const hit of hits) console.log(`${hit.rel}:${hit.line} ${hit.name}`);
    console.error(`[dangling-global-lint] --specs: ${hits.length} dangling identifier(s).`);
    process.exit(1);
  }
  console.log(`[dangling-global-lint] --specs: clean (${files.length} file(s)).`);
}

// ---------------------------------------------------------------------------
// Server mode
// ---------------------------------------------------------------------------

function runServer({ reportOnly, updateBaseline = false }) {
  const allow = preadJson.readJson(S.SERVER_GLOBALS_PATH, { globals: [] });
  const allowSet = new Set(allow.globals || []);

  const toolFailures = [];
  const scanFiles = [];

  for (const file of preadJson.discoverServerTree()) {
    const rel = preadJson.relFromCtmRoot(file);
    const regime = preadJson.serverTreeRegime(rel);
    if (regime === 'server') {
      scanFiles.push({ file, rel });
      continue;
    }
    if (regime === 'client') continue; // public/** is the client pass's job
    toolFailures.push(`${rel}: matches no regime (the server tree is server.js, root-level project `
      + `.js files and ${S.SERVER_TREE_DIRS.join('/, ')}/) -- add it to SERVER_TREE_DIRS if it is server code`);
  }

  const counts = new Map(); // rel -> { count, hits: [ref], pageContextUnresolved }
  let referencesChecked = 0;
  let pageContextResolved = 0;
  let pageContextUnresolved = 0;

  for (const { file, rel } of scanFiles) {
    const result = resolveFileReferences(file, rel, { allowSet });
    if (result.failure) {
      toolFailures.push(result.failure);
      continue;
    }
    referencesChecked += result.referencesChecked;
    pageContextResolved += result.pageContextHits.length;
    pageContextUnresolved += result.hits.filter((hit) => hit.pageContext).length;
    counts.set(rel, { count: result.hits.length, hits: result.hits, pageContextHits: result.pageContextHits });
  }

  const rels = [...counts.keys()].sort();
  const unresolvedTotal = rels.reduce((n, rel) => n + counts.get(rel).count, 0);

  if (toolFailures.length) {
    for (const msg of toolFailures) console.error(`[dangling-global-lint] --server: FATAL: ${msg}`);
    if (reportOnly) {
      console.log('[dangling-global-lint] --report --server: tool failure(s) above (fail closed); report mode always exits 0.');
      return;
    }
    process.exit(2);
  }

  if (updateBaseline) {
    const baseline = readServerBaseline();
    if (!baseline.ok) {
      console.error(`[dangling-global-lint] --server --update-baseline: FATAL: ${baseline.error}`);
      process.exit(2);
    }
    const next = {};
    const refused = [];
    for (const rel of rels) {
      const { count } = counts.get(rel);
      if (count === 0) continue; // zero-count entries are dropped, never carried
      const existing = baseline.files[rel];
      if (existing && count > existing.count) {
        refused.push(`${rel}: ${count} > ${existing.count}`);
        continue;
      }
      next[rel] = { count, reason: (existing && existing.reason) || 'unreviewed' };
    }
    if (refused.length) {
      for (const r of refused) {
        console.error(`[dangling-global-lint] --server --update-baseline: REFUSED, entry would grow -- ${r}`);
      }
      console.error('[dangling-global-lint] --server --update-baseline: the baseline only ratchets down; '
        + 'fix the new hit or amend the baseline in its own reviewed commit (G-6). Nothing was written.');
      process.exit(2);
    }
    fs.writeFileSync(S.SERVER_BASELINE_PATH, `${JSON.stringify({ version: 1, files: next }, null, 2)}\n`);
    console.log(`[dangling-global-lint] --server --update-baseline: wrote ${Object.keys(next).length} `
      + `file entr(ies) to ${path.relative(S.CTM_ROOT, S.SERVER_BASELINE_PATH)} (counts only).`);
    return;
  }

  if (reportOnly) {
    console.log(`[dangling-global-lint] --report --server: ${scanFiles.length} file(s) scanned, `
      + `${referencesChecked} references checked, ${unresolvedTotal} unresolved, `
      + `${pageContextResolved} page-context reference(s) resolved, ${pageContextUnresolved} unresolved page-context hit(s).`);
    for (const rel of rels) {
      for (const hit of counts.get(rel).hits) {
        console.log(`  ${hit.pageContext ? 'PAGE-CONTEXT-UNRESOLVED' : 'UNRESOLVED'} ${rel}:${hit.line} ${hit.name}`);
      }
    }
    for (const rel of rels) {
      for (const hit of counts.get(rel).pageContextHits) {
        console.log(`  PAGE-CONTEXT ${rel}:${hit.line} ${hit.name}`);
      }
    }
    return;
  }

  const baseline = readServerBaseline();
  if (!baseline.ok) {
    console.error(`[dangling-global-lint] --server: FATAL: ${baseline.error}`);
    process.exit(2);
  }

  const above = [];
  const below = [];
  for (const rel of rels) {
    const floor = Object.prototype.hasOwnProperty.call(baseline.files, rel) ? baseline.files[rel].count : 0;
    const count = counts.get(rel).count;
    if (count > floor) above.push(rel);
    else if (count < floor) below.push(rel);
  }

  if (above.length) {
    for (const rel of above) {
      for (const hit of counts.get(rel).hits) console.log(`${rel}:${hit.line} ${hit.name}`);
    }
    const total = above.reduce((n, rel) => n + counts.get(rel).count, 0);
    console.error(`[dangling-global-lint] --server: ${above.length} file(s) above baseline (${total} dangling identifier(s)).`);
    process.exit(1);
  }

  if (below.length) {
    console.log(`[dangling-global-lint] --server: ${below.length} file(s) below baseline `
      + `(${below.join(', ')}); run --update-baseline to ratchet the baseline down.`);
    return;
  }

  console.log('[dangling-global-lint] --server: clean.');
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

function main() {
  const args = process.argv.slice(2);
  const client = preadJson.option(args, '--client');
  const server = preadJson.option(args, '--server');
  const specs = preadJson.option(args, '--specs');
  const report = preadJson.option(args, '--report');
  const updateBaseline = preadJson.option(args, '--update-baseline');

  if (updateBaseline && !server) {
    console.error('usage: dangling-global-lint.js --server --update-baseline  (--update-baseline is server-regime only)');
    process.exit(2);
  }

  if (!client && !server && !specs && !report) {
    console.error('usage: dangling-global-lint.js --client | --server | --specs | --report');
    process.exit(2);
  }

  if (updateBaseline) {
    runServer({ reportOnly: false, updateBaseline: true });
    return;
  }

  if (report) {
    preadJson.runClient({ reportOnly: true });
    runServer({ reportOnly: true });
    runSpecs({ reportOnly: true });
    return;
  }

  if (client) preadJson.runClient({ reportOnly: false });
  if (server) runServer({ reportOnly: false });
  if (specs) runSpecs({ reportOnly: false });
}
exports.newScope = newScope;
exports.declareName = declareName;
exports.scopeResolves = scopeResolves;
exports.nearestFunctionScope = nearestFunctionScope;
exports.declarePatternNames = declarePatternNames;
exports.hoistVarDeclarations = hoistVarDeclarations;
exports.hoistVarDeclarationsInBody = hoistVarDeclarationsInBody;
exports.predeclareStatementLexicals = predeclareStatementLexicals;
exports.pageContextCalleeName = pageContextCalleeName;
exports.typeofGuardedNames = typeofGuardedNames;
exports.withTypeofGuards = withTypeofGuards;
exports.collectFreeIdentifiers = collectFreeIdentifiers;
exports.clientDeclaredNames = clientDeclaredNames;
exports.readServerBaseline = readServerBaseline;
exports.clientAllowedGlobals = clientAllowedGlobals;
exports.resolveFileReferences = resolveFileReferences;
exports.runSpecs = runSpecs;
exports.runServer = runServer;
exports.main = main;
