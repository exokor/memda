'use strict';

// credential-census-scan — the shared scanning code of the response-credential census.
//
// Layer 1 (tests/response-credential-census.test.js) walks every HTTP handler source and fails on a
// credential-NAMED response field outside REVIEWED. Layer 2 (tests/response-credential-taint.test.js)
// follows a credential VALUE from the expression that yields it to the response sink, under ANY key
// name. Both need the same writer recognition and the same HTTP-surface helpers, so they live here,
// once, instead of in two copies. The escape check of layer 1 uses the same file for its response
// writer predicate.
//
// This is the MEMDA copy; the CTM copy is packages/ctm/tests/helpers/credential-census-scan.js
// and the two are kept byte-identical. Memda spells its own copy rather than requiring the CTM one
// across projects: the literal `../../packages/ctm/tests/helpers/…` contains a project
// directory, and tools/layout-literal-lint.js counts that as a NEW `path-contains` site in a memda
// test file — a shrink-only ratchet (lint/layout-literal-baseline.json) whose row could only be
// added by editing a ledger this brief does not own. Duplicating one file is cheaper than that row.
//
// The scanners never execute a handler, bind a port or read a brain DB: the only input is source TEXT.

const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');

// ---------------------------------------------------------------------------------------------
// Response writers: the call shapes that write a JSON response body.
//
// Layer 1 recognises a writer by NAME. The lists differ per project (each project has its own
// `jsonResponse`-shaped helpers), so the names are the CALLER's; only the recognition code is here.
// ---------------------------------------------------------------------------------------------

function calleeName(callee) {
  if (!callee) return null;
  if (callee.type === 'Identifier') return callee.name;
  if (callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier') return callee.property.name;
  return null;
}

function isResponseObject(node) {
  if (!node) return false;
  if (node.type === 'Identifier') return /^(res|response|_res|resp)$/i.test(node.name);
  if (node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier') {
    return /^(res|response)$/i.test(node.property.name);
  }
  return false;
}

function isStatusLike(node) {
  if (!node) return false;
  if (node.type === 'Literal') return typeof node.value === 'number';
  if (node.type === 'Identifier') return /^(status|statusCode|status_code|code)$/i.test(node.name);
  // A defaulted status parameter (`function send(res, status = 200, data)`) reads as its default.
  if (node.type === 'AssignmentPattern') return isStatusLike(node.left);
  if (node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier') {
    return /^(status|statusCode|code)$/i.test(node.property.name);
  }
  return false;
}

// `(name) => boolean` for one project's writer names.
function writerNameMatcher(names) {
  const re = new RegExp(`^(?:${names.join('|')})$`);
  return (name) => typeof name === 'string' && re.test(name);
}

// The payload argument of a response-writing call, or null when the call is not one.
function writerPayload(node, isWriterName) {
  const callee = node.callee;
  const name = calleeName(callee);
  const args = node.arguments || [];
  if (callee.type === 'MemberExpression' && name === 'end' && isResponseObject(callee.object)) {
    const first = args[0];
    if (first && first.type === 'CallExpression' && calleeName(first.callee) === 'stringify'
      && first.callee.type === 'MemberExpression'
      && first.callee.object.type === 'Identifier' && first.callee.object.name === 'JSON') {
      return first.arguments[0] || null;
    }
    return null;
  }
  if (!name || !isWriterName(name)) return null;
  const resIndex = args.findIndex((arg) => isResponseObject(arg));
  let rest = args.slice(resIndex >= 0 ? resIndex + 1 : 0);
  if (rest.length === 0) rest = args;
  if (rest.length === 0) return null;
  if (isStatusLike(rest[0]) && rest.length > 1) return rest[1];
  return rest[0];
}

// A call that writes an HTTP RESPONSE body — the strict form the escape check counts. Either the raw
// `res.end(JSON.stringify(…))` shape, or one of this project's writer names handed a response object.
// The name alone is not enough: layer 1's name list matches common CLIENT method names (`json`,
// `send`, `fail`, `reply`) on non-response receivers, which would report ~180 client-side calls in
// CTM as if they were response writers. A body that is not JSON (`res.end(body)`, a download, an SSE
// frame) is not counted — layer 1 does not read those either.
function isResponseWriterCall(node, isWriterName) {
  if (!node || node.type !== 'CallExpression') return false;
  const name = calleeName(node.callee);
  const args = node.arguments || [];
  if (name === 'end' && node.callee.type === 'MemberExpression' && isResponseObject(node.callee.object)) {
    return args.some((argument) => argument && argument.type === 'CallExpression'
      && calleeName(argument.callee) === 'stringify'
      && argument.callee.type === 'MemberExpression'
      && argument.callee.object.type === 'Identifier' && argument.callee.object.name === 'JSON');
  }
  if (name && isWriterName(name)) return args.some((argument) => isResponseObject(argument));
  return false;
}

// Every response-writing call of one source text, in source order.
function responseWriterCalls(source, rel, isWriterName) {
  const ast = parse(source, rel);
  const calls = [];
  (function visit(node) {
    if (!node || typeof node !== 'object' || !node.type) return;
    if (isResponseWriterCall(node, isWriterName)) {
      calls.push({ line: node.loc.start.line, text: source.slice(node.start, node.end).replace(/\s+/g, ' ').slice(0, 90) });
    }
    for (const key in node) {
      if (key === 'loc' || key === 'range') continue;
      const value = node[key];
      if (Array.isArray(value)) {
        for (const child of value) if (child && typeof child === 'object' && child.type) visit(child);
      } else if (value && typeof value === 'object' && value.type) visit(value);
    }
  })(ast);
  return calls;
}

// ---------------------------------------------------------------------------------------------
// Source enumeration (shared by the escape check of both census tests).
// ---------------------------------------------------------------------------------------------

function walkJs(dir, out) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) walkJs(abs, out);
    else if (entry.name.endsWith('.js')) out.push(abs);
  }
  return out;
}

function parse(source, rel) {
  try {
    return acorn.parse(source, {
      ecmaVersion: 'latest', sourceType: 'script', locations: true, allowHashBang: true, allowReturnOutsideFunction: true,
    });
  } catch (error) {
    throw new Error(`acorn failed to parse ${rel}: ${error.message}`);
  }
}

const repoRel = (root, abs) => path.relative(root, abs).split(path.sep).join('/');

// ---------------------------------------------------------------------------------------------
// Layer 2 — credential-source taint. SOURCES, SANITIZERS and SINKS are the three lists the
// analysis understands; every one is spelled out here so the test can print them.
// ---------------------------------------------------------------------------------------------

// A credential source is one of these expressions (TAINT_SOURCE_DOCS is what the test prints):
//   1. `readUserShellEnv('X_API_KEY')` — the user's login shell is the one place a provider key is
//      read from the environment;
//   2. `process.env.X` / `env.X` / `env['X']` where X matches /(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/;
//   3. `execFileSync('security', …)` — a macOS keychain read;
//   4. `fs.readFileSync(path)` / `fs.readFile(path, …)` where the path spells auth/credential/
//      oauth/token/secret/auth_headers/.credentials;
//   5. `getModelProviderWithKey(…)`, `openProviderKey(…)`, `.api_key_encrypted`, `.apiKeyEncrypted`;
//   6. `.access_token`, `.refresh_token`, `.keyString`;
//   7. a settings getter whose key literal matches /_api_key|_token|secret/.
const TAINT_SOURCE_DOCS = [
  "readUserShellEnv('X_API_KEY')",
  "process.env.X / env.X / env['X'] where X matches /(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/",
  "execFileSync('security', …) (macOS keychain)",
  'fs.readFileSync(path)/readFile(path) where path matches /auth|credential|oauth|token|secret|auth_headers|\\.credentials/',
  'getModelProviderWithKey(…), openProviderKey(…), .api_key_encrypted, .apiKeyEncrypted',
  '.access_token, .refresh_token, .keyString',
  'settings getter with a key literal matching /_api_key|_token|secret/',
];

// A sanitizer stops propagation (SANITIZER_DOCS is what the test prints):
//   1. a call whose name contains mask/redact/hash/fingerprint/sha;
//   2. `Boolean(x)` and `!!x` / `!x`;
//   3. `x.length`, `typeof x`, a comparison (===, !==, <, …) and the boolean-returning string
//      methods (startsWith, includes, indexOf, test, …);
//   4. the identifier `DETECTED_CREDENTIAL_TOKEN` (the placeholder a setup probe hands back).
const SANITIZER_DOCS = [
  'a call whose name contains mask/redact/hash/fingerprint/sha',
  'Boolean(x), !x / !!x',
  'x.length, typeof x, comparisons (===, !==, <, …), and boolean-returning string methods',
  'the identifier DETECTED_CREDENTIAL_TOKEN',
];

const SINK_DOCS = [
  'the payload argument of every JSON response writer layer 1 recognises, under ANY key name',
];

const CREDENTIAL_ENV_NAME = /(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/;
const CREDENTIAL_MEMBER_PROP = /^(api_key_encrypted|apiKeyEncrypted|access_token|refresh_token|keyString)$/;
const CREDENTIAL_PATH = /auth|credential|oauth|token|secret|auth_headers|\.credentials/i;
const SETTINGS_KEY = /_api_key|_token|secret/i;
const SANITIZER_CALL = /(mask|redact|hash|fingerprint|sha)/i;
const KEYCHAIN_COMMAND = /^(?:\/usr\/bin\/)?security$/;
const KEYCHAIN_CALLS = /^(execFileSync|execSync|spawnSync)$/;
const SOURCE_CALLS = /^(readUserShellEnv|getModelProviderWithKey|openProviderKey|loadProviderKey|readProviderKey)$/;
const FILE_READ_CALLS = /^(readFileSync|readFile|readFileSyncSafe|readJsonFile)$/;
const SETTINGS_GETTERS = /^(get|load|read|require)?[Ss]etting(s)?$|^getConfigValue$|^config\.get$/;
const SAFE_IDENTIFIER = 'DETECTED_CREDENTIAL_TOKEN';
// A boolean or numeric fact about the value, never the value: `k.length`, `k.startsWith(…)`,
// `k.includes(…)`, `k.indexOf(…)`, `regex.test(k)`, …
const BOOLEAN_MEMBER = new Set([
  'length', 'startsWith', 'endsWith', 'includes', 'indexOf', 'lastIndexOf', 'search', 'match',
  'matchAll', 'localeCompare', 'charCodeAt', 'codePointAt', 'test', 'some', 'every', 'has',
]);
const COMPARISON_OPS = new Set(['===', '!==', '==', '!=', '<', '>', '<=', '>=', 'instanceof', 'in']);

function isEnvObject(node) {
  if (!node) return false;
  if (node.type === 'Identifier') return /^(env|environment)$/.test(node.name);
  if (node.type === 'MemberExpression') {
    if (!node.computed && node.property.type === 'Identifier') return node.property.name === 'env';
    if (node.computed && node.property.type === 'Literal') return node.property.value === 'env';
  }
  return false;
}

// The static string a node spells, when it spells one (`'x'`, `` `x` ``, `'a' + 'b'`, `path.join(…,
// 'x')`). Null when the value is only known at run time.
function staticStringsOf(node, out = []) {
  if (!node) return out;
  if (node.type === 'Literal') { if (typeof node.value === 'string') out.push(node.value); return out; }
  if (node.type === 'TemplateLiteral') {
    for (const quasi of node.quasis) out.push(quasi.value.cooked || '');
    for (const expression of node.expressions) staticStringsOf(expression, out);
    return out;
  }
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    staticStringsOf(node.left, out);
    staticStringsOf(node.right, out);
    return out;
  }
  if (node.type === 'CallExpression') {
    for (const argument of node.arguments || []) staticStringsOf(argument, out);
    return out;
  }
  if (node.type === 'ArrayExpression') {
    for (const element of node.elements || []) staticStringsOf(element, out);
    return out;
  }
  return out;
}

function expressionSpells(node, pattern) {
  return staticStringsOf(node).some((value) => pattern.test(value));
}

// `ctx` carries the taint facts of the scope being read: `{ env: Map<name, boolean>, summary:
// Map<functionName, boolean> }`.
function isTainted(node, ctx) {
  if (!node) return false;
  switch (node.type) {
    case 'Identifier':
      if (node.name === SAFE_IDENTIFIER) return false;
      return ctx.env.get(node.name) === true;
    case 'Literal':
    case 'ThisExpression':
    case 'Super':
      return false;
    case 'TemplateLiteral':
      return node.expressions.some((expression) => isTainted(expression, ctx));
    case 'AwaitExpression':
      return isTainted(node.argument, ctx);
    case 'UnaryExpression':
      // typeof x / !x / !!x are facts about the value, never the value.
      if (node.operator === 'typeof' || node.operator === '!') return false;
      return isTainted(node.argument, ctx);
    case 'BinaryExpression':
      return COMPARISON_OPS.has(node.operator) ? false : isTainted(node.left, ctx) || isTainted(node.right, ctx);
    case 'LogicalExpression':
      return isTainted(node.left, ctx) || isTainted(node.right, ctx);
    case 'ConditionalExpression':
      return isTainted(node.consequent, ctx) || isTainted(node.alternate, ctx);
    case 'SequenceExpression':
      return node.expressions.some((expression) => isTainted(expression, ctx));
    case 'ObjectExpression':
      return node.properties.some((property) => (property.type === 'SpreadElement'
        ? isTainted(property.argument, ctx)
        : isTainted(property.value, ctx)));
    case 'ArrayExpression':
      return node.elements.some((element) => element && isTainted(element, ctx));
    case 'MemberExpression':
      return memberIsTainted(node, ctx);
    case 'CallExpression':
      return callIsTainted(node, ctx);
    case 'NewExpression':
      return (node.arguments || []).some((argument) => isTainted(argument, ctx));
    case 'SpreadElement':
      return isTainted(node.argument, ctx);
    default:
      return false;
  }
}

function memberPropertyName(node) {
  if (!node.computed && node.property && node.property.type === 'Identifier') return node.property.name;
  if (node.computed && node.property && node.property.type === 'Literal' && typeof node.property.value === 'string') return node.property.value;
  return null;
}

function memberIsTainted(node, ctx) {
  const property = memberPropertyName(node);
  if (property && BOOLEAN_MEMBER.has(property)) return false;
  if (property && CREDENTIAL_MEMBER_PROP.test(property)) return true;
  if (property && CREDENTIAL_ENV_NAME.test(property) && isEnvObject(node.object)) return true;
  return isTainted(node.object, ctx);
}

function callIsTainted(node, ctx) {
  const name = calleeName(node.callee) || '';
  const args = node.arguments || [];
  if (SANITIZER_CALL.test(name)) return false;
  if (/^Boolean$/.test(name)) return false;
  if (KEYCHAIN_CALLS.test(name) && args.length > 0 && expressionSpells(args[0], KEYCHAIN_COMMAND)) return true;
  if (SOURCE_CALLS.test(name)) return true;
  if (name === 'readUserShellEnv') return true;
  if (FILE_READ_CALLS.test(name) && args.some((argument) => expressionSpells(argument, CREDENTIAL_PATH))) return true;
  // A settings getter named after the key it reads: `getSetting('anthropic_api_key')`.
  if ((SETTINGS_GETTERS.test(name) || /setting/i.test(name))
    && args.some((argument) => expressionSpells(argument, SETTINGS_KEY))) return true;
  // A SAME-FILE function whose own `return` is tainted for THESE arguments (one hop: the callee's
  // body is read in this file, a callee defined in another file is opaque).
  if (ctx.callTaint && ctx.callTaint(node, ctx)) return true;
  return false;
}

// Binding names introduced by a declaration target (Identifier, ObjectPattern, ArrayPattern).
function bindingNames(node, out = []) {
  if (!node) return out;
  if (node.type === 'Identifier') out.push(node.name);
  else if (node.type === 'ObjectPattern') {
    for (const property of node.properties) {
      if (property.type === 'RestElement') bindingNames(property.argument, out);
      else bindingNames(property.value, out);
    }
  } else if (node.type === 'ArrayPattern') {
    for (const element of node.elements) if (element) bindingNames(element, out);
  } else if (node.type === 'AssignmentPattern') bindingNames(node.left, out);
  else if (node.type === 'RestElement') bindingNames(node.argument, out);
  return out;
}

function functionNameOf(node, parents) {
  if (node.type === 'FunctionDeclaration' && node.id) return node.id.name;
  if (node.type === 'FunctionExpression' && node.id) return node.id.name;
  const parent = parents.get(node);
  if (parent) {
    if (parent.type === 'VariableDeclarator' && parent.id && parent.id.name) return parent.id.name;
    if (parent.type === 'Property' && parent.key) return parent.key.name || String(parent.key.value);
    if (parent.type === 'MethodDefinition' && parent.key) return parent.key.name;
    if (parent.type === 'AssignmentExpression' && parent.left) {
      return parent.left.name || (parent.left.property && parent.left.property.name) || null;
    }
  }
  return null;
}

const FUNCTION_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);

// Walk the statements of ONE scope (function body or module) in source order, updating `env` and
// calling `onWriter(callNode, ctx)` for every response-writing call found. Nested functions are NOT
// entered: they are separate scopes and scanTaint visits them itself.
function walkScope(node, env, ctx, onWriter) {
  if (!node || typeof node !== 'object' || !node.type) return;
  if (FUNCTION_TYPES.has(node.type)) return;
  if (node.type === 'VariableDeclarator') {
    if (node.id) for (const name of bindingNames(node.id)) env.set(name, isTainted(node.init, ctx));
  } else if (node.type === 'AssignmentExpression' && node.left) {
    if (node.left.type === 'Identifier') env.set(node.left.name, isTainted(node.right, ctx));
  } else if (node.type === 'CallExpression') {
    if (ctx.isWriterCall(node)) onWriter(node, ctx);
  }
  for (const key in node) {
    if (key === 'loc' || key === 'range') continue;
    const value = node[key];
    if (Array.isArray(value)) {
      for (const child of value) if (child && typeof child === 'object' && child.type) walkScope(child, env, ctx, onWriter);
    } else if (value && typeof value === 'object' && value.type) {
      walkScope(value, env, ctx, onWriter);
    }
  }
}

function nestedScopesOf(body) {
  const scopes = [];
  (function visit(node) {
    if (!node || typeof node !== 'object' || !node.type) return;
    if (FUNCTION_TYPES.has(node.type)) { scopes.push(node); return; }
    for (const key in node) {
      if (key === 'loc' || key === 'range') continue;
      const value = node[key];
      if (Array.isArray(value)) {
        for (const child of value) if (child && typeof child === 'object' && child.type) visit(child);
      } else if (value && typeof value === 'object' && value.type) visit(value);
    }
  })(body);
  return scopes;
}

// Every function this FILE defines by name: `function f() {}`, `const f = () => {}`, `x.f = () => {}`.
// The one-hop taint hop reads these bodies.
function fileFunctionsOf(ast) {
  const functions = new Map();
  (function visit(node) {
    if (!node || typeof node !== 'object' || !node.type) return;
    let name = null;
    let fn = null;
    if (node.type === 'FunctionDeclaration' && node.id) { name = node.id.name; fn = node; }
    else if (node.type === 'VariableDeclarator' && node.id && node.id.type === 'Identifier'
      && node.init && FUNCTION_TYPES.has(node.init.type)) { name = node.id.name; fn = node.init; }
    else if (node.type === 'AssignmentExpression' && node.right && FUNCTION_TYPES.has(node.right.type)
      && node.left.type === 'Identifier') { name = node.left.name; fn = node.right; }
    if (name && fn && !functions.has(name)) functions.set(name, fn);
    for (const key in node) {
      if (key === 'loc' || key === 'range') continue;
      const value = node[key];
      if (Array.isArray(value)) {
        for (const child of value) if (child && typeof child === 'object' && child.type) visit(child);
      } else if (value && typeof value === 'object' && value.type) visit(value);
    }
  })(ast);
  return functions;
}

// Every `return` of one scope, never descending into a nested function.
function collectReturns(body, onReturn) {
  (function visit(node) {
    if (!node || typeof node !== 'object' || !node.type) return;
    if (FUNCTION_TYPES.has(node.type)) return;
    if (node.type === 'ReturnStatement') onReturn(node);
    for (const key in node) {
      if (key === 'loc' || key === 'range') continue;
      const value = node[key];
      if (Array.isArray(value)) {
        for (const child of value) if (child && typeof child === 'object' && child.type) visit(child);
      } else if (value && typeof value === 'object' && value.type) visit(value);
    }
  })(body);
}

// The taint pass over one source text: `{ sinks, findings, sources, sanitizers }`.
//
// Scope: ONE FILE. Propagation is (a) inside a function or the module scope, statement by
// statement, through const/let assignment, destructuring, member access on a tainted object,
// template literals, || / ?? / ternary, object and array literals; and (b) one hop into a SAME-FILE
// function whose own `return` is tainted (the summary fixpoint below). Calls into other files are
// not opened.
function scanTaint(source, rel, options = {}) {
  const writerNames = options.writerNames || [];
  const isWriterName = writerNameMatcher(writerNames);
  const ast = parse(source, rel);
  const parents = new WeakMap();
  const scopes = [];
  (function collect(node, parent) {
    if (!node || typeof node !== 'object' || !node.type) return;
    parents.set(node, parent);
    if (FUNCTION_TYPES.has(node.type)) scopes.push({ node, name: functionNameOf(node, parents) || '<unknown>' });
    for (const key in node) {
      if (key === 'loc' || key === 'range') continue;
      const value = node[key];
      if (Array.isArray(value)) {
        for (const child of value) if (child && typeof child === 'object' && child.type) collect(child, node);
      } else if (value && typeof value === 'object' && value.type) collect(value, node);
    }
  })(ast, null);

  const scopeOf = [...scopes.map((scope) => ({ ...scope, body: scope.node.body })), { node: ast, name: '<module>', body: ast }];
  const sinks = [];
  const fileFunctions = fileFunctionsOf(ast);

  // The one-hop hop: a call to a SAME-FILE function is tainted when that function's own `return` is
  // tainted for THESE arguments (its parameters are bound from the caller's arguments). A callee
  // defined in another file is opaque -- opening it would be a cross-file read this pass does not
  // do. The stack is the recursion guard: a cycle answers false rather than looping.
  const evaluating = new Set();
  const callTaintCache = new WeakMap();
  function callTaint(call, ctx) {
    const name = calleeName(call.callee) || '';
    const fn = fileFunctions.get(name);
    if (!fn || evaluating.has(name)) return false;
    if (callTaintCache.has(call)) return callTaintCache.get(call);
    evaluating.add(name);
    const inner = new Map();
    const params = fn.params || [];
    const args = call.arguments || [];
    params.forEach((param, index) => {
      const argument = args[index];
      if (!argument) return;
      const tainted = isTainted(argument, ctx);
      for (const bound of bindingNames(param)) inner.set(bound, tainted);
    });
    const innerCtx = { env: inner, callTaint };
    walkScope(fn.body, inner, { ...innerCtx, isWriterCall: () => false }, () => {});
    let result = false;
    collectReturns(fn.body, (statement) => {
      if (isTainted(statement.argument, innerCtx)) result = true;
    });
    evaluating.delete(name);
    callTaintCache.set(call, result);
    return result;
  }

  const recordSink = (scopeName) => (call, ctx) => {
    const payload = writerPayload(call, isWriterName);
    if (!payload || !isTainted(payload, ctx)) return;
    sinks.push({
      file: rel,
      fn: scopeName,
      line: payload.loc ? payload.loc.start.line : call.loc.start.line,
      sinkLine: call.loc.start.line,
      payloadText: source.slice(payload.start, payload.end).replace(/\s+/g, ' ').slice(0, 120),
    });
  };

  // Every function scope, and the module scope, read statement by statement so a binding is tainted
  // from the point it is assigned.
  for (const scope of scopeOf) {
    const env = new Map();
    walkScope(scope.body, env, { env, callTaint, isWriterCall: (call) => writerPayload(call, isWriterName) !== null }, recordSink(scope.name));
  }

  // Nested closures read a tainted outer binding: re-run each nested scope with its parent's final
  // env as the seed, so `const key = …; on('x', () => res.end(JSON.stringify({ data: key })))` is
  // not missed.
  for (const scope of scopeOf) {
    const outer = new Map();
    walkScope(scope.body, outer, { env: outer, callTaint, isWriterCall: () => false }, () => {});
    for (const nested of nestedScopesOf(scope.body)) {
      const name = functionNameOf(nested, parents) || '<anonymous>';
      const env = new Map(outer);
      walkScope(nested.body, env, { env, callTaint, isWriterCall: (call) => writerPayload(call, isWriterName) !== null }, recordSink(name));
    }
  }

  const seen = new Set();
  const findings = sinks.filter((sink) => {
    const key = `${sink.file}#${sink.fn}@${sink.sinkLine}:${sink.line}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).sort((a, b) => (a.line - b.line) || (a.fn < b.fn ? -1 : 1));
  return { findings, sources: TAINT_SOURCE_DOCS, sanitizers: SANITIZER_DOCS, sinks: SINK_DOCS };
}

module.exports = {
  calleeName,
  isResponseObject,
  isStatusLike,
  writerNameMatcher,
  writerPayload,
  isResponseWriterCall,
  responseWriterCalls,
  parse,
  walkJs,
  repoRel,
  scanTaint,
  TAINT_SOURCE_DOCS,
  SANITIZER_DOCS,
  SINK_DOCS,
};
