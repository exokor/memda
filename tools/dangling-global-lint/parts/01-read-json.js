'use strict';
const S = require('../state');
const fs = require('node:fs');
const path = require('node:path');
const TEMPLATE_PLACEHOLDER_RE = /^__CTM_[A-Z0-9_]+__$/;



function readJson(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function option(args, name) {
  return args.includes(name);
}

// ---------------------------------------------------------------------------
// File discovery
// ---------------------------------------------------------------------------

function walk(dir, excludeDirs, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(S.CTM_ROOT, full).replace(/\\/g, '/');
    if (excludeDirs.some((ex) => rel === ex || rel.startsWith(`${ex}/`))) continue;
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      walk(full, excludeDirs, out);
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(full);
    }
  }
  return out;
}

function clientJsFiles() {
  return walk(path.join(S.CTM_ROOT, 'public', 'js'), ['public/js/vendor', 'public/m'])
    .sort();
}

// Path of a discovered file relative to CTM_ROOT, in the `/`-separated form the diagnostics and
// the baseline keys use on every platform.
function relFromCtmRoot(absPath) {
  return path.relative(S.CTM_ROOT, absPath).replace(/\\/g, '/');
}

// Regime of a discovered .js file: 'client' (public/**), 'server' (the non-test server tree),
// or null ("no regime" -- a tool failure, see the header). The test tiers/docs/lint are
// not discovered at all (SERVER_TREE_EXCLUDES), which is why they are not a regime here.
function serverTreeRegime(rel) {
  if (rel.startsWith('public/')) return 'client';
  if (!rel.endsWith('.js')) return null;
  if (!rel.includes('/')) return 'server'; // root-level project file (server.js, session-integrity.js, ...)
  for (const dir of S.SERVER_TREE_DIRS) {
    if (rel.startsWith(`${dir}/`)) return 'server';
  }
  return null;
}

// Every .js of the non-test server tree, absolute paths, sorted. Any discovered file whose
// regime is null is reported by runServer() as a tool failure.
function discoverServerTree() {
  return walk(S.CTM_ROOT, S.SERVER_TREE_EXCLUDES).sort();
}

// Extracts every `<script>...</script>` block WITHOUT a src attribute from index.html, in
// document order, each tagged with the 1-based line number its content starts on (so
// diagnostics point at real index.html line numbers, not offsets into a stitched blob).
function extractInlineScripts(html) {
  const blocks = [];
  const re = /<script(\s[^>]*)?>([\s\S]*?)<\/script>/g;
  let m;
  while ((m = re.exec(html))) {
    const attrs = m[1] || '';
    if (/\bsrc\s*=/.test(attrs)) continue;
    const body = m[2] || '';
    if (!body.trim()) continue;
    // Line number the body's first character sits on -- count newlines up to that offset.
    const bodyOffset = m.index + m[0].indexOf(body);
    const startLine = html.slice(0, bodyOffset).split('\n').length;
    blocks.push({ code: body, startLine });
  }
  return blocks;
}

// Ordered list of external <script src="..."> basenames (query strings stripped), used for
// the load-order check.
function extractScriptOrder(html) {
  const order = [];
  const re = /<script\s+[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/g;
  let m;
  while ((m = re.exec(html))) {
    const src = m[1].split('?')[0];
    order.push({ src, index: order.length, htmlIndex: m.index });
  }
  return order;
}

// ---------------------------------------------------------------------------
// AST helpers
// ---------------------------------------------------------------------------

function parse(code, opts) {
  return S.acorn.parse(code, {
    ecmaVersion: 'latest',
    sourceType: 'script',
    allowReturnOutsideFunction: true,
    allowAwaitOutsideFunction: true,
    locations: true,
    ...opts,
  });
}

// Function parameters and catch bindings are EXCLUDED from the
// tree-wide `declared` set -- a param or catch binding can only satisfy a reference inside
// its own function/catch body, never mask an unrelated dangling call elsewhere in the tree
// (e.g. `function helper(_recordRowsFlapDiagnostic) {}` must never make a real dangling call
// to `_recordRowsFlapDiagnostic()` somewhere else in the file resolve). This is the
// "simplest sound version" the documented fallback clause permits: plain block-scoped
// `let`/`const` locals are NOT given their own scope (documented residual below) -- only
// params and catch bindings get real lexical scoping, via `ctx.scopeStack` (innermost-first
// array of Sets, threaded through the recursive visit the same way `umdRootParams` is).
// var/let/const/function/class declarations at ANY nesting depth still go tree-wide, per the
// documentation: keep top-level/function-level declarations tree-wide.
//
// RESIDUAL (documented per the fallback clause above): a `let`/`const` declared inside a
// nested block (not a function param, not a catch binding) is still tree-wide -- a same-named
// block-scoped local declared anywhere in the file could still mask an unrelated dangling
// call to that name elsewhere in the same file. This is strictly narrower than the pre-fix
// behavior (which also let PARAMS mask real bugs, as the earlier review reproduced), and
// narrower still than doing no scope tracking at all.

// Extracts every bound name from a binding pattern (Identifier / ObjectPattern / ArrayPattern
// / AssignmentPattern / RestElement) into `sink`. Any expression reachable from the pattern
// that is NOT itself a binding -- a default value (`= expr` in AssignmentPattern), or a
// computed property key (`{ [expr]: x }`) -- is visited as a normal reference-bearing
// expression via `visitExpr`, so a dangling call inside a default parameter value or a
// computed destructuring key is still caught.
function walkBindingPattern(node, sink, ctx, visitExpr) {
  if (!node) return;
  switch (node.type) {
    case 'Identifier':
      sink.add(node.name);
      break;
    case 'AssignmentPattern':
      walkBindingPattern(node.left, sink, ctx, visitExpr);
      visitExpr(node.right, ctx);
      break;
    case 'RestElement':
      walkBindingPattern(node.argument, sink, ctx, visitExpr);
      break;
    case 'ArrayPattern':
      for (const el of node.elements) if (el) walkBindingPattern(el, sink, ctx, visitExpr);
      break;
    case 'ObjectPattern':
      for (const prop of node.properties) {
        if (prop.type === 'RestElement') { walkBindingPattern(prop.argument, sink, ctx, visitExpr); continue; }
        if (prop.computed) visitExpr(prop.key, ctx);
        walkBindingPattern(prop.value, sink, ctx, visitExpr);
      }
      break;
    default:
      // Not actually a binding (e.g. a MemberExpression target inside a destructuring
      // ASSIGNMENT, `({a: obj.x} = y)`) -- it's a reference-bearing expression.
      visitExpr(node, ctx);
      break;
  }
}

// Walks a pattern that is a REASSIGNMENT target, not a declaration (destructuring
// assignment's left-hand side, or a bare `for (x of arr)` loop variable with no `let`/`const`/
// `var`) -- every Identifier here must already resolve to something, so it's a reference, not
// a new binding.
function walkReferencePattern(node, ctx, visitExpr) {
  if (!node) return;
  switch (node.type) {
    case 'Identifier':
      visitExpr(node, ctx);
      break;
    case 'AssignmentPattern':
      walkReferencePattern(node.left, ctx, visitExpr);
      visitExpr(node.right, ctx);
      break;
    case 'RestElement':
      walkReferencePattern(node.argument, ctx, visitExpr);
      break;
    case 'ArrayPattern':
      for (const el of node.elements) if (el) walkReferencePattern(el, ctx, visitExpr);
      break;
    case 'ObjectPattern':
      for (const prop of node.properties) {
        if (prop.type === 'RestElement') { walkReferencePattern(prop.argument, ctx, visitExpr); continue; }
        if (prop.computed) visitExpr(prop.key, ctx);
        walkReferencePattern(prop.value, ctx, visitExpr);
      }
      break;
    default:
      visitExpr(node, ctx);
      break;
  }
}

// Detects the UMD wrapper shape `(function(root, factory){...})(GLOBAL_EXPR, ...)` for a
// CallExpression whose callee is a FunctionExpression -- if the first param looks like it
// will be bound to a global object, returns that param's name (to be threaded onto
// ctx.umdRootParams so nested `<paramName>.X = ...` assignments are recognized as global
// exports), else null. Shared between the main declared/reference walk and the
// provider-order pass so both use the SAME detection.
function umdRootParamFor(node) {
  if (node.type !== 'CallExpression' || !node.callee || node.callee.type !== 'FunctionExpression') return null;
  const firstParam = node.callee.params[0];
  const firstArg = node.arguments[0];
  if (!firstParam || firstParam.type !== 'Identifier' || !firstArg) return null;
  const looksGlobal = firstArg.type === 'ThisExpression'
    || (firstArg.type === 'Identifier' && ['window', 'globalThis', 'self'].includes(firstArg.name))
    || firstArg.type === 'ConditionalExpression'
    || firstArg.type === 'LogicalExpression';
  return looksGlobal ? firstParam.name : null;
}

// Recursively walks the tree, producing:
//  - `declared` (mutated in place): every tree-wide declared name -- function/class ids,
//    var/let/const binding names (ANY depth), `window.X =`/`globalThis.X =`/`self.X =` and
//    UMD `root.X = <expr>` assignment targets. Function params and catch bindings are
//    deliberately NOT added here (see the comment above `walkBindingPattern`).
//  - `references`: every Identifier used in a position that must resolve to something --
//    call/new callees, plain reads, assignment targets (`x = 1` needs x to already exist),
//    update targets (`x++`), computed member/index expressions, computed property keys,
//    destructuring-assignment (not declaration) targets, and default-parameter-value
//    expressions. Object/class member KEYS (non-computed), MemberExpression property names
//    (non-computed), and statement labels are correctly excluded (they are not variable
//    references at all).
//  - `exports`: every `window.X =`/`globalThis.X =`/`self.X =`/UMD `root.X =` assignment,
//    as `{ name, node }` -- used both to populate `declared` and, by the caller, for the
//    load-order check (this REPLACES a separate, narrower
//    window./globalThis.-only re-implementation that never saw UMD `root.X =` exports).
function collect(ast, declared) {
  const references = [];
  const exports = [];

  function addRef(node, ctx) {
    // Capture the scope chain active right now -- scopeStack arrays are only ever extended
    // via spread-into-a-new-array (pushScope), never mutated in place, so this reference
    // keeps exactly the param/catch scopes that were in effect when it was written.
    if (node && node.type === 'Identifier') references.push({ name: node.name, node, scopeStack: ctx.scopeStack });
  }

  function recordExport(objName, propName, ctx) {
    if (objName === 'window' || objName === 'globalThis' || objName === 'self'
        || (ctx.umdRootParams && ctx.umdRootParams.has(objName))) {
      declared.add(propName);
      return true;
    }
    return false;
  }

  function pushScope(ctx, names) {
    return { ...ctx, scopeStack: [...ctx.scopeStack, names] };
  }

  function visitFunctionLike(node, ctx) {
    if (node.id) declared.add(node.id.name); // tree-wide, as documented above
    // Params are bound into `paramScope` LEFT TO RIGHT while ctx already embeds
    // that same (mutating) Set, so an EARLIER param is visible to a LATER param's default
    // value expression (`function f(a, b = a) {}`, or the object-pattern-param equivalent
    // `function f({a, b = a}) {}`) -- real JS scoping this codebase actually uses; the first
    // review found false positives here: idleTtlMs/idleHandleTtlMs in lib/browser-session-broker.js,
    // maxPerSession/maxRecordsPerSession in lib/browser-session-registry.js, allowedOrigin/
    // allowedOrigins in lib/browser-use-adapter.js, mcpReadyTimeoutMs in lib/memda-supervisor.js).
    const paramScope = new Set();
    const paramCtx = pushScope(ctx, paramScope);
    for (const p of node.params) walkBindingPattern(p, paramScope, paramCtx, visit);
    visit(node.body, paramCtx);
  }

  function visitObjectExpressionLike(node, ctx) {
    for (const prop of node.properties) {
      if (prop.type === 'SpreadElement' || prop.type === 'RestElement') { visit(prop.argument, ctx); continue; }
      if (prop.computed) visit(prop.key, ctx);
      // A shorthand property `{ foo }` is BOTH the key "foo" (not a reference) AND a
      // reference to the variable "foo" -- `prop.value` is the same Identifier node as
      // `prop.key` in that case, so visiting `.value` as an expression is correct either way.
      // A method shorthand `{ foo() {} }` has `.value` = the FunctionExpression, also correct.
      if (prop.value) visit(prop.value, ctx);
    }
  }

  function visit(node, ctx) {
    if (!node || typeof node.type !== 'string') return;

    switch (node.type) {
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        visitFunctionLike(node, ctx);
        return;

      case 'VariableDeclarator':
        walkBindingPattern(node.id, declared, ctx, visit); // tree-wide, per the ruling
        if (node.init) visit(node.init, ctx);
        return;

      case 'ClassDeclaration':
      case 'ClassExpression':
        if (node.id) declared.add(node.id.name);
        if (node.superClass) visit(node.superClass, ctx);
        if (node.body) visit(node.body, ctx);
        return;

      case 'MethodDefinition':
      case 'PropertyDefinition':
        if (node.computed) visit(node.key, ctx);
        if (node.value) visit(node.value, ctx);
        return;

      case 'StaticBlock':
        for (const stmt of node.body) visit(stmt, ctx);
        return;

      case 'CatchClause': {
        const catchScope = new Set();
        if (node.param) walkBindingPattern(node.param, catchScope, ctx, visit);
        visit(node.body, pushScope(ctx, catchScope));
        return;
      }

      case 'AssignmentExpression': {
        const left = node.left;
        if (left.type === 'Identifier') {
          addRef(left, ctx); // `x = ...` needs x to already exist
        } else if (left.type === 'MemberExpression') {
          const objName = left.object && left.object.type === 'Identifier' ? left.object.name : null;
          const isExport = !left.computed && left.property && left.property.type === 'Identifier'
            && objName && recordExport(objName, left.property.name, ctx);
          if (isExport) exports.push({ name: left.property.name, node: left.property });
          visit(left.object, ctx);
          if (left.computed) visit(left.property, ctx);
        } else {
          // Destructuring ASSIGNMENT (not declaration) -- every name must already exist.
          walkReferencePattern(left, ctx, visit);
        }
        visit(node.right, ctx);
        return;
      }

      case 'UpdateExpression':
        if (node.argument.type === 'Identifier') addRef(node.argument, ctx);
        else visit(node.argument, ctx);
        return;

      case 'MemberExpression':
        visit(node.object, ctx);
        if (node.computed) visit(node.property, ctx);
        // non-computed `.property` is a property NAME, never a variable reference
        return;

      case 'ObjectExpression':
        visitObjectExpressionLike(node, ctx);
        return;

      // Reached only via GENERIC fallback recursion (a bare destructuring reassignment
      // target with no declaration, e.g. `for ({a, b} of pairs)`) -- binding-position
      // ObjectPattern/ArrayPattern nodes are always consumed directly by
      // walkBindingPattern() from their real parent (VariableDeclarator/params/catch) and
      // never reach this generic switch at all.
      case 'ObjectPattern':
      case 'ArrayPattern':
        walkReferencePattern(node, ctx, visit);
        return;

      case 'LabeledStatement':
        visit(node.body, ctx);
        return; // node.label is not a variable
      case 'BreakStatement':
      case 'ContinueStatement':
        return; // node.label (if any) is not a variable

      case 'MetaProperty':
        return; // `new.target` / `import.meta` -- meta/property are keywords, not variables

      case 'Identifier':
        addRef(node, ctx);
        return;

      default:
        break;
    }

    // Generic fallback for every node type with no binding/label semantics of its own
    // (expressions, statements, control flow) -- recurse into every child, threading the
    // UMD-root-parameter detection the same way the earlier version did.
    let nextCtx = ctx;
    const umdParam = node.type === 'CallExpression' ? umdRootParamFor(node) : null;
    if (umdParam) {
      const nextUmdRootParams = new Set(ctx.umdRootParams || []);
      nextUmdRootParams.add(umdParam);
      nextCtx = { ...ctx, umdRootParams: nextUmdRootParams };
    }

    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'parent') continue;
      const value = node[key];
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item && typeof item.type === 'string') visit(item, nextCtx);
        }
      } else if (value && typeof value.type === 'string') {
        visit(value, nextCtx);
      }
    }
  }

  visit(ast, { scopeStack: [], umdRootParams: null });
  return { references, exports };
}

// A reference resolves LOCALLY if its name is bound in any enclosing function-param or
// catch-binding scope on the reference's own scope chain (each reference in `collect()`'s
// output carries the `scopeStack` array that was active when it was visited).
function resolvesLocally(name, scopeStack) {
  if (!scopeStack) return false;
  for (let i = scopeStack.length - 1; i >= 0; i -= 1) {
    if (scopeStack[i].has(name)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// load-order heuristic (report-only, see header comment)
// ---------------------------------------------------------------------------

// Finds top-level (module-factory-body or Program-body) `const/let X = <expr containing
// globalThis.Y or window.Y>` declarations, returning [{ name: Y, line }].
function findModuleTopLevelGlobalCaptures(ast, code) {
  const hits = [];

  function isGlobalMemberRead(node) {
    if (!node) return null;
    if (node.type === 'MemberExpression' && !node.computed
        && node.object && node.object.type === 'Identifier'
        && ['window', 'globalThis', 'self'].includes(node.object.name)
        && node.property && node.property.type === 'Identifier') {
      return node.property.name;
    }
    return null;
  }

  // Shallow scan of an expression for a direct globalThis.X/window.X member read, without
  // descending into nested function bodies (a capture INSIDE a function isn't module-eval-time).
  function scanForCapture(node, found) {
    if (!node || typeof node.type !== 'string') return;
    const direct = isGlobalMemberRead(node);
    if (direct) found.push(direct);
    if (node.type === 'FunctionExpression' || node.type === 'FunctionDeclaration'
        || node.type === 'ArrowFunctionExpression') return;
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'range' || key === 'start' || key === 'end') continue;
      const value = node[key];
      if (Array.isArray(value)) {
        for (const item of value) if (item && typeof item.type === 'string') scanForCapture(item, found);
      } else if (value && typeof value.type === 'string') {
        scanForCapture(value, found);
      }
    }
  }

  function scanBody(statements) {
    for (const stmt of statements) {
      if (stmt.type !== 'VariableDeclaration') continue;
      if (stmt.kind !== 'const' && stmt.kind !== 'let') continue;
      for (const decl of stmt.declarations) {
        if (!decl.init) continue;
        const found = [];
        scanForCapture(decl.init, found);
        for (const name of found) {
          hits.push({ name, line: stmt.loc.start.line });
        }
      }
    }
  }

  // UMD detection: Program body's lone ExpressionStatement wrapping a CallExpression whose
  // callee is a FunctionExpression and whose last argument is a FunctionExpression (the
  // factory) -- scan the factory's direct body statements. Otherwise scan Program body itself.
  let scanned = false;
  for (const stmt of ast.body) {
    if (stmt.type !== 'ExpressionStatement' || stmt.expression.type !== 'CallExpression') continue;
    const call = stmt.expression;
    if (!call.callee || call.callee.type !== 'FunctionExpression') continue;
    const lastArg = call.arguments[call.arguments.length - 1];
    if (lastArg && lastArg.type === 'FunctionExpression' && lastArg.body && lastArg.body.type === 'BlockStatement') {
      scanBody(lastArg.body.body);
      scanned = true;
    }
  }
  if (!scanned) scanBody(ast.body);

  return hits;
}

// ---------------------------------------------------------------------------
// Client mode
// ---------------------------------------------------------------------------

function runClient({ reportOnly }) {
  const allow = readJson(S.CLIENT_GLOBALS_PATH, { globals: [], loadOrderExceptions: {} });
  const allowSet = new Set(allow.globals || []);
  const loadOrderExceptions = allow.loadOrderExceptions || {};

  const indexPath = path.join(S.CTM_ROOT, 'public', 'index.html');
  const html = fs.readFileSync(indexPath, 'utf8');
  const inlineBlocks = extractInlineScripts(html);
  const scriptOrder = extractScriptOrder(html);
  const browserRoles = require('../../split-file/browser-consumer-roles');
  const jsFiles = browserRoles.clientAnalysisSources({ projectRoot: S.CTM_ROOT, scriptOrder, files: clientJsFiles() });

  const declared = new Set();
  const allRefs = []; // { file, line, name, scopeStack }
  // name -> minimum script-order index of a file whose collect() `exports` named it (reuses
  // collect()'s own UMD-root detection instead of a separate,
  // narrower window./globalThis.-only re-implementation).
  const providerOrder = new Map();

  function orderIndexForFile(absFile) {
    const rel = path.relative(path.join(S.CTM_ROOT, 'public'), absFile).replace(/\\/g, '/');
    const entry = scriptOrder.find((s) => s.src === rel || s.src.endsWith(`/${rel}`));
    return entry ? entry.index : -1;
  }

  const perFileCaptures = []; // { file, order, captures: [{name, line}] }

  // Parse each public/js file.
  for (const { file, code, program } of jsFiles) {
    let ast;
    try {
      ast = parse(code);
    } catch (err) {
      console.error(`[dangling-global-lint] parse error in ${path.relative(S.CTM_ROOT, file)}: ${err.message}`);
      process.exitCode = 1;
      continue;
    }
    const { references, exports: fileExports } = require('../../split-file/browser-consumer-roles').collectClientFile({ file, code, ast, declared, collect, nodeGlobals: S.NODE_GLOBAL_NAMES, projectRoot: S.CTM_ROOT, served: () => orderIndexForFile(file) >= 0 });
    for (const r of references) {
      allRefs.push({ ...browserRoles.classicPhysicalLocation(program, file, r.node.loc.start.line), name: r.name, scopeStack: r.scopeStack });
    }
    const order = orderIndexForFile(file);
    for (const exp of fileExports) {
      if (order < 0) continue;
      if (!providerOrder.has(exp.name) || providerOrder.get(exp.name) > order) providerOrder.set(exp.name, order);
    }
    const captures = findModuleTopLevelGlobalCaptures(ast, code);
    if (captures.length) perFileCaptures.push({ file, order, captures, program });
  }

  // Parse index.html's inline scripts (they run after every external <script src> that
  // precedes them in the document, and in this codebase that's effectively "last").
  for (const block of inlineBlocks) {
    let ast;
    try {
      ast = parse(block.code);
    } catch (err) {
      console.error(`[dangling-global-lint] parse error in index.html inline script at line ${block.startLine}: ${err.message}`);
      process.exitCode = 1;
      continue;
    }
    const { references } = collect(ast, declared);
    for (const r of references) {
      allRefs.push({ file: indexPath, line: block.startLine - 1 + r.node.loc.start.line, name: r.name, scopeStack: r.scopeStack });
    }
  }

  // Report every reference whose name isn't declared anywhere, isn't resolvable via its
  // own local (param/catch) scope chain, isn't a builtin, isn't allowlisted, and isn't a
  // request-time template placeholder (lib/api/static.js substitutes `__CTM_SOME_FLAG__`
  // tokens into index.html before it's ever served -- this lint parses the pre-substitution
  // checked-in source, where they look like bare Identifiers but never reach the browser as
  // JS references at all).
  const failures = [];
  for (const ref of allRefs) {
    if (declared.has(ref.name)) continue;
    if (resolvesLocally(ref.name, ref.scopeStack)) continue;
    if (S.BROWSER_BUILTINS.has(ref.name)) continue;
    if (allowSet.has(ref.name)) continue;
    if (TEMPLATE_PLACEHOLDER_RE.test(ref.name)) continue;
    failures.push(ref);
  }

  // Exits 1 on any non-exempt finding.
  const loadOrderFindings = [];
  for (const { file, order, captures, program } of perFileCaptures) {
    for (const cap of captures) {
      const providerOrderIdx = providerOrder.has(cap.name) ? providerOrder.get(cap.name) : null;
      if (providerOrderIdx === null) continue; // not provided anywhere we can see -- not a load-order issue per se
      if (providerOrderIdx > order) {
        const origin = browserRoles.classicPhysicalLocation(program, file, cap.line);
        const key = `${path.basename(file)}:${cap.name}`;
        const exempt = Object.prototype.hasOwnProperty.call(loadOrderExceptions, key)
          || Object.prototype.hasOwnProperty.call(loadOrderExceptions, cap.name);
        loadOrderFindings.push({ file: path.relative(S.CTM_ROOT, origin.file).replace(/\\/g, '/'), line: origin.line, name: cap.name, exempt });
      }
    }
  }

  if (!reportOnly) {
    for (const f of failures) {
      console.log(`${path.relative(S.CTM_ROOT, f.file)}:${f.line} ${f.name}`);
    }
    const liveFindings = loadOrderFindings.filter((f) => !f.exempt);
    if (loadOrderFindings.length) {
      console.log('--- load-order findings ---');
      for (const f of loadOrderFindings) {
        console.log(`${f.file}:${f.line} ${f.name}${f.exempt ? ' [allowlisted]' : ''}`);
      }
    }
    if (failures.length || liveFindings.length) {
      if (failures.length) console.error(`[dangling-global-lint] --client: ${failures.length} dangling identifier(s).`);
      if (liveFindings.length) console.error(`[dangling-global-lint] --client: ${liveFindings.length} non-exempt load-order finding(s).`);
      process.exit(1);
    }
    console.log('[dangling-global-lint] --client: clean.');
    return;
  }

  console.log(`[dangling-global-lint] --report --client: ${declared.size} declared names, `
    + `${allRefs.length} references checked, ${failures.length} unresolved, ${loadOrderFindings.length} load-order finding(s).`);
  for (const f of failures) console.log(`  UNRESOLVED ${path.relative(S.CTM_ROOT, f.file)}:${f.line} ${f.name}`);
  for (const f of loadOrderFindings) console.log(`  load-order ${f.file}:${f.line} ${f.name}${f.exempt ? ' [allowlisted]' : ''}`);
}
exports.readJson = readJson;
exports.option = option;
exports.walk = walk;
exports.clientJsFiles = clientJsFiles;
exports.relFromCtmRoot = relFromCtmRoot;
exports.serverTreeRegime = serverTreeRegime;
exports.discoverServerTree = discoverServerTree;
exports.extractInlineScripts = extractInlineScripts;
exports.extractScriptOrder = extractScriptOrder;
exports.parse = parse;
exports.walkBindingPattern = walkBindingPattern;
exports.walkReferencePattern = walkReferencePattern;
exports.umdRootParamFor = umdRootParamFor;
exports.collect = collect;
exports.resolvesLocally = resolvesLocally;
exports.findModuleTopLevelGlobalCaptures = findModuleTopLevelGlobalCaptures;
exports.runClient = runClient;
