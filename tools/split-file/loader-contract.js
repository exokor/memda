'use strict';

// Neutral loader-contract leaf of the public runtime closure guard (moved unchanged from
// tools/check-public-runtime-closure.js).
//
// SOURCE TOOLING ONLY: parser loading, lexical scope/loader-site extraction, payload enumeration,
// contained Node CommonJS/ESM resolution over the candidate payload and ordinary literal admission.
// Only Node builtins, the repository's dev Acorn and the pure scope analyzer are loaded; nothing is
// written, executed or resolved from the application.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const Module = require('node:module');
// Existing, exported, PURE scope analyzer (tools/test-impact-graph.js). It requires only Node builtins
// plus the repository's dev Acorn, spawns nothing and loads no application module; its CLI is
// guarded by `require.main`. Using it gives this guard real lexical binding identities - function
// parameters, block/var/catch/import bindings - instead of assuming every `module` identifier is
// the CommonJS module object. Both files are source tooling and are never part of the payload.
const { analyzeScopes } = require('../test-impact-graph');

const PRODUCT_SOURCE_EXTENSIONS = Object.freeze(['.js', '.cjs', '.mjs']);
// Node's CommonJS extension search for an extensionless specifier is exactly .js/.json/.node.
// `.cjs`/`.mjs` are NOT appended by Node, so a bare `require('./dep')` with only `dep.cjs`
// present is not a load Node can perform; an explicit `require('./dep.cjs')` still is.
const COMMONJS_EXTENSIONS = Object.freeze(['.js', '.json', '.node']);
const SKIPPED_DIRECTORY_NAMES = Object.freeze(['node_modules']);
// One path segment: no empty segment, no `.`/`..`, no separator. The full value must equal its own
// POSIX normalization, so `a/./b`, `a//b`, `a/` and absolute paths are all refused up front.
const PATH_SEGMENT = /^[A-Za-z0-9._@+-]+$/u;
const DEPENDENCY_FIELDS = Object.freeze(['dependencies', 'optionalDependencies']);
const PARSER_ANCHORS = Object.freeze(['packages/ctm/package.json', 'package.json']);

// ---------------------------------------------------------------------------
// small deterministic helpers
// ---------------------------------------------------------------------------

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

// The exact normalization the census uses: drop position/loc/raw, sort keys recursively,
// keep array order and literal values. A reformatted but AST-identical expression hashes the same.
// `analyzeScopes` annotates VariableDeclarator nodes with this internal field. It is metadata about
// the scope walk, not source, so it must never enter an expression digest - otherwise every
// reviewed census hash would change.
const SCOPE_METADATA_KEY = '__kind';

function isScopeMetadataKey(key) {
  return key === SCOPE_METADATA_KEY;
}

function clean(node) {
  if (Array.isArray(node)) return node.map(clean);
  if (node && typeof node === 'object') {
    return Object.fromEntries(Object.keys(node)
      .filter((key) => !['loc', 'start', 'end', 'raw', SCOPE_METADATA_KEY].includes(key))
      .sort()
      .map((key) => [key, clean(node[key])]));
  }
  return node;
}

function expressionDigest(node) {
  return sha256Hex(JSON.stringify(clean(node)));
}

function normalizeRelative(value) {
  return value.split(path.sep).join('/');
}

function isContained(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!path.isAbsolute(relative)
    && relative !== '..'
    && !relative.startsWith(`..${path.sep}`));
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function refusal(subject, message) {
  return `${subject}: ${message}`;
}

function refuse(subject, message) {
  throw new Error(refusal(subject, message));
}

function packageNameOf(specifier) {
  const segments = specifier.split('/');
  return specifier.startsWith('@') ? segments.slice(0, 2).join('/') : segments[0];
}

function sortedUnique(values) {
  return [...new Set(values)].sort();
}

// ---------------------------------------------------------------------------
// parser loading (dev Acorn through the real CTM node_modules tree)
// ---------------------------------------------------------------------------

function loadParser(repoRoot) {
  const attempts = [];
  for (const anchorRelative of PARSER_ANCHORS) {
    const anchor = path.join(repoRoot, anchorRelative);
    if (!fs.existsSync(anchor)) continue;
    try {
      return createRequire(anchor).call(null, 'acorn');
    } catch (error) {
      attempts.push(`${anchorRelative}: ${error.message}`);
    }
  }
  refuse('<closure>', `cannot load the reviewed Acorn parser from this checkout (${attempts.join('; ') || 'no package.json anchor'})`);
  return null;
}

function parseModuleSource(acorn, source, file) {
  const options = {
    ecmaVersion: 'latest',
    locations: true,
    allowHashBang: true,
    allowReturnOutsideFunction: true,
  };
  // Script grammar first, module fallback: this is the exact parse order the census
  // uses, so a source file's recorded AST digest is reproducible from the shipped bytes.
  try {
    return acorn.parse(source, { ...options, sourceType: 'script' });
  } catch (scriptError) {
    try {
      return acorn.parse(source, { ...options, sourceType: 'module' });
    } catch (moduleError) {
      refuse(file, `JavaScript parse failed (script grammar: ${scriptError.message}; module grammar: ${moduleError.message})`);
      return null;
    }
  }
}

// ---------------------------------------------------------------------------
// AST enumeration
// ---------------------------------------------------------------------------

// The static property name of a member expression, including its computed literal spelling.
// Acorn's TemplateElement stores its decoded string on `value.cooked`, guarded here because a
// template with an invalid escape has no cooked value.
function memberPropertyName(node) {
  const property = node.property;
  if (!property) return null;
  if (property.type === 'Identifier' && !node.computed) return property.name;
  if (property.type === 'PrivateIdentifier') return null;
  if (property.type === 'Literal' && (typeof property.value === 'string' || typeof property.value === 'number')) {
    return String(property.value);
  }
  if (property.type === 'TemplateLiteral') {
    if (property.expressions.length !== 0 || property.quasis.length !== 1) return null;
    const element = property.quasis[0];
    const cooked = element && element.value ? element.value.cooked : undefined;
    return typeof cooked === 'string' ? cooked : null;
  }
  return null;
}

function memberPath(node) {
  if (!node || node.type !== 'MemberExpression') return null;
  const object = node.object;
  const property = node.property;
  if (object.type !== 'Identifier') return null;
  if (property.type !== 'Identifier' && property.type !== 'Literal') return null;
  if (node.computed && property.type === 'Identifier') return null;
  return `${object.name}.${property.name ?? property.value}`;
}

const NODE_MODULE_SPECIFIERS = Object.freeze(['node:module', 'module']);
const FORBIDDEN_FUNCTION_CONSTRUCTORS = Object.freeze(['Function', 'AsyncFunction', 'GeneratorFunction']);
const LOADER_VALUE_KINDS = new Set(['require', 'requireResolve', 'moduleRequire', 'moduleLoad']);

// ---------------------------------------------------------------------------
// Lexical binding identity
//
// Names alone are not identities: `function patch(module, method) { const original = module && module[method]; }`
// declares a LOCAL `module` that has nothing to do with the CommonJS module object. The guard
// therefore keys every loader alias/namespace by the resolved lexical BINDING (declaring scope +
// name), and treats `require`/`module` as the CJS globals only where they are not shadowed.
// ---------------------------------------------------------------------------

function buildScopeIndex(ast) {
  const { scopeFor, program } = analyzeScopes(ast);
  const nodeScope = new Map();
  const scopeIds = new Map();
  const idOf = (scope) => {
    if (!scopeIds.has(scope)) scopeIds.set(scope, scopeIds.size);
    return scopeIds.get(scope);
  };
  idOf(program);
  const descend = (node, scope) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const entry of node) descend(entry, scope);
      return;
    }
    if (typeof node.type !== 'string') return;
    const here = scopeFor.get(node) || scope;
    nodeScope.set(node, here);
    for (const key of Object.keys(node)) {
      if (isScopeMetadataKey(key)) continue;
      const value = node[key];
      if (value && typeof value === 'object') descend(value, here);
    }
  };
  descend(ast, program);
  return { program, nodeScope, scopeIds, idOf };
}

// The declaring scope of `name` as seen from `scope`, or null for an unresolvable (global) name.
function resolveBinding(scope, name) {
  for (let current = scope; current; current = current.parent) {
    if (current.names && current.names.has(name)) return current;
  }
  return null;
}

function bindingKeyOf(scopeIndex, scope, name) {
  const declaring = resolveBinding(scope, name);
  if (!declaring) return null;
  return `${scopeIndex.idOf(declaring)}\u0000${name}`;
}

// The loader VALUE an expression denotes, or null. Bounded by construction: direct identifiers,
// conditional/logical branches, `bind/call/apply` on a loader, module-namespace members, and the
// require function returned by `createRequire(...)`. Unrecognised transfers are caught separately.
function loaderValueKind(node, state, nodeScope) {
  if (!node) return null;
  switch (node.type) {
    case 'Identifier': {
      const key = bindingKeyOf(state.scopeIndex, nodeScope.get(node) || state.scopeIndex.program, node.name);
      if (key) return state.bindings.get(key) || null;
      // Unshadowed CJS globals only. `Module` and `createRequire` are NOT globals: they must come
      // from a real node:module require/import binding, so a local object of the same name is never
      // mistaken for one.
      if (node.name === 'require') return 'require';
      if (node.name === 'module') return 'moduleNamespace';
      return null;
    }
    case 'MemberExpression': {
      // A computed member with a static literal IS the dotted form (`require['resolve']('./x')`, `module['require']`)
      // and must be enumerated; a computed member that is NOT a static literal on a loader value refuses, never ignores.
      const property = memberPropertyName(node);
      const objectKind = loaderValueKind(node.object, state, nodeScope);
      if (objectKind === 'moduleNamespace') {
        if (property === 'createRequire') return 'createRequire';
        if (property === 'require') return 'moduleRequire';
        if (property === '_load') return 'moduleLoad';
        if (property === null) return 'unreviewed-member';
        return null;
      }
      // Split-file seam: `S.__require`/`S.__module` ARE the split entry's loader and module, so `.__require(expr)` is a dynamic site like the original `require(expr)`.
      if (property === '__require') return 'require';
      if (property === '__module') return 'moduleNamespace';
      if (!LOADER_VALUE_KINDS.has(objectKind)) return null;
      if (objectKind === 'require' && property === 'resolve') return 'requireResolve';
      if (property === null) return 'unreviewed-member';
      if (['bind', 'call', 'apply'].includes(property)) return objectKind;
      return null;
    }
    case 'CallExpression': {
      const calleeKind = loaderValueKind(node.callee, state, nodeScope);
      if (calleeKind === 'createRequire') return 'require';
      if (calleeKind === 'require') {
        // `require('node:module')` is the module namespace object, not a load value.
        const argument = node.arguments.length === 1 ? staticStringValue(node.arguments[0]) : null;
        if (argument && NODE_MODULE_SPECIFIERS.includes(argument)) return 'moduleNamespace';
      }
      return null;
    }
    case 'LogicalExpression':
      return mergeLoaderKinds(
        loaderValueKind(node.left, state, nodeScope),
        loaderValueKind(node.right, state, nodeScope),
      );
    case 'ConditionalExpression':
      return mergeLoaderKinds(
        loaderValueKind(node.consequent, state, nodeScope),
        loaderValueKind(node.alternate, state, nodeScope),
      );
    case 'SequenceExpression':
      return loaderValueKind(node.expressions[node.expressions.length - 1], state, nodeScope);
    case 'AssignmentPattern':
      return loaderValueKind(node.right, state, nodeScope);
    default:
      return null;
  }
}

function isLoaderName(node, state, nodeScope) {
  if (!node || node.type !== 'Identifier') return false;
  const scope = nodeScope.get(node) || state.scopeIndex.program;
  const key = bindingKeyOf(state.scopeIndex, scope, node.name);
  if (key) return state.bindings.has(key);
  return node.name === 'require' || node.name === 'module';
}

// Merge the two branches of a conditional/logical loader expression. `options.requireFn || require`
// is the reviewed injectable-loader default, so a one-sided branch keeps that kind; two DIFFERENT
// loader kinds are reported as `mixed` rather than silently picking one.
function mergeLoaderKinds(left, right) {
  if (left && right) return left === right ? left : 'mixed';
  return left || right || null;
}

// Does this expression mention a loader VALUE somewhere the bounded analysis above does not
// classify? Called only on binding initializers, so an unrecognised transfer such as
// `wrap(require)` or `[require][0]` refuses instead of becoming an untracked loader.
function mentionsLoaderValue(node, state, nodeScope, { isCallee = false, isMemberObject = false } = {}) {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some((entry) => mentionsLoaderValue(entry, state, nodeScope));
  if (typeof node.type !== 'string') return false;
  if (node.type === 'Identifier') {
    if (isCallee || isMemberObject) return false;
    return isLoaderName(node, state, nodeScope);
  }
  if (node.type === 'UnaryExpression') return false;
  if (node.type === 'BinaryExpression' && ['==', '===', '!=', '!==', '<', '>', '<=', '>='].includes(node.operator)) return false;
  // A loader used INSIDE a nested function is that function's own business: the whole-file site
  // enumeration visits it there. Descending here would flag every object literal that happens to
  // carry a method calling `require(...)`.
  if (['FunctionExpression', 'ArrowFunctionExpression', 'FunctionDeclaration', 'ClassBody', 'StaticBlock'].includes(node.type)) return false;
  for (const key of Object.keys(node)) {
    if (['loc', 'start', 'end', 'raw'].includes(key) || isScopeMetadataKey(key)) continue;
    const value = node[key];
    if (!value || typeof value !== 'object') continue;
    const isCalleePosition = (node.type === 'CallExpression' || node.type === 'NewExpression') && key === 'callee';
    const entries = Array.isArray(value) ? value : [value];
    for (const entry of entries) {
      if (mentionsLoaderValue(entry, state, nodeScope, { isCallee: isCalleePosition, isMemberObject: key === 'object' })) return true;
    }
  }
  return false;
}

// Bounded alias/namespace discovery keyed by lexical BINDING identity, plus an explicit refusal for
// a recognised loader VALUE copied into an owner this analysis cannot classify.
function collectLoaderAliases(ast, file, state, nodeScope) {
  // Returns TRUE only when a NEW binding was inserted. A same-kind rebind is a no-op that reports
  // false, and a conflicting kind refuses. Progress must reflect ACTUAL insertions: an
  // already-resolved owner that is merely touched again must not keep the fixpoint alive.
  const bind = (key, kind, label) => {
    if (key === null) return false;
    const previous = state.bindings.get(key);
    if (previous === kind) return false;
    if (previous !== undefined) {
      refuse(file, `loader alias ${label} is bound to two different loader kinds (${previous}, ${kind})`);
    }
    state.bindings.set(key, kind);
    state.analysis.bindingInsertions += 1;
    return true;
  };
  // A name with no declaring lexical binding has no stable identity. An invented global key would
  // be write-only - every later read resolves by binding and would never find it - so a recognised
  // loader value in that position refuses instead of being silently dropped.
  const refuseUnowned = (name, expression, node) => {
    const kind = loaderValueKind(expression, state, nodeScope);
    if (!kind && !mentionsLoaderValue(expression, state, nodeScope)) return false;
    refuse(file, `loader value assigned to ${name} at line ${node.loc ? node.loc.start.line : '?'} has no lexical declaration and must be reviewed`);
    return true;
  };
  const keyFor = (name, scope) => bindingKeyOf(state.scopeIndex, scope, name);

  // Source-ordered binding collection, then a fixpoint. A single pass would miss an ownership chain
  // whose later link is defined before its earlier one (`const a = require; const b = a;`).
  const pending = [];
  const descend = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const entry of node) descend(entry); return; }
    if (typeof node.type !== 'string') return;
    const scope = nodeScope.get(node) || state.scopeIndex.program;
    if (node.type === 'VariableDeclarator' && node.init) {
      if (node.id.type === 'Identifier') pending.push({ name: node.id.name, scope, expression: node.init, node });
      else if (node.id.type === 'ObjectPattern') pending.push({ pattern: node.id, scope, expression: node.init, node });
    } else if (node.type === 'AssignmentExpression' && node.left.type === 'Identifier') {
      pending.push({ name: node.left.name, scope, expression: node.right, node });
    } else if (node.type === 'AssignmentPattern' && node.left.type === 'Identifier') {
      pending.push({ name: node.left.name, scope, expression: node.right, node });
    } else if (node.type === 'ImportDeclaration' && NODE_MODULE_SPECIFIERS.includes(staticStringValue(node.source))) {
      for (const specifier of node.specifiers) {
        const key = keyFor(specifier.local.name, scope);
        if (specifier.type === 'ImportNamespaceSpecifier' || specifier.type === 'ImportDefaultSpecifier') {
          bind(key, 'moduleNamespace', specifier.local.name);
          continue;
        }
        const imported = specifier.imported ? (specifier.imported.name ?? specifier.imported.value) : null;
        if (imported === 'createRequire') bind(key, 'createRequire', specifier.local.name);
      }
    }
    for (const key of Object.keys(node)) {
      if (['loc', 'start', 'end', 'raw'].includes(key) || isScopeMetadataKey(key)) continue;
      const value = node[key];
      if (value && typeof value === 'object') descend(value);
    }
  };
  descend(ast);

  const keyOfItem = (item) => keyFor(item.name, item.scope);
  const isResolved = (item) => (item.name ? state.bindings.has(keyOfItem(item)) : true);

  let progress = true;
  while (progress) {
    progress = false;
    state.analysis.aliasRounds += 1;
    for (const item of pending) {
      if (item.name) {
        if (keyOfItem(item) === null) {
          // Sloppy assignment with no declaration: refuse a recognised loader value, ignore an
          // ordinary one. Checked every round so a chain cannot resolve into it later.
          refuseUnowned(item.name, item.expression, item.node);
          continue;
        }
        if (isResolved(item)) continue;
        const kind = loaderValueKind(item.expression, state, nodeScope);
        if (kind === 'unreviewed-member') {
          refuse(file, `loader owner ${item.name} is taken from a computed member this analysis cannot classify at line ${item.node.loc ? item.node.loc.start.line : '?'}`);
        }
        if (kind === 'mixed') {
          refuse(file, `loader owner ${item.name} mixes loader kinds at line ${item.node.loc ? item.node.loc.start.line : '?'} and must be reviewed`);
        }
        if (kind === 'moduleNamespace') {
          progress = bind(keyOfItem(item), 'moduleNamespace', item.name) || progress;
          continue;
        }
        if (kind) progress = bind(keyOfItem(item), kind, item.name) || progress;
        continue;
      }
      const objectKind = loaderValueKind(item.expression, state, nodeScope);
      if (objectKind !== 'moduleNamespace') continue;
      for (const property of item.pattern.properties) {
        if (property.type !== 'Property') continue;
        const key = property.key ? (property.key.name ?? property.key.value) : null;
        const local = property.value && property.value.type === 'Identifier' ? property.value.name : null;
        if (!local) continue;
        const localKey = keyFor(local, item.scope);
        if (key === 'createRequire') progress = bind(localKey, 'createRequire', local) || progress;
        else if (key === 'require') progress = bind(localKey, 'moduleRequire', local) || progress;
        else if (key === '_load') progress = bind(localKey, 'moduleLoad', local) || progress;
      }
    }
  }

  // Anything still unresolved is refused when it actually transfers a loader value. A recognised
  // loader owner that this bounded analysis cannot classify never becomes an ignored call.
  for (const item of pending) {
    if (item.name) {
      if (isResolved(item)) continue;
      if (!mentionsLoaderValue(item.expression, state, nodeScope)) continue;
      refuse(file, `unreviewed loader-value transfer at line ${item.node.loc ? item.node.loc.start.line : '?'} is not a recognised loader owner and must be reviewed`);
      continue;
    }
    const objectKind = loaderValueKind(item.expression, state, nodeScope);
    for (const property of item.pattern.properties) {
      if (property.type !== 'Property') continue;
      const key = property.key ? (property.key.name ?? property.key.value) : null;
      if (!['require', 'createRequire', '_load'].includes(key)) continue;
      if (objectKind === null && mentionsLoaderValue(item.expression, state, nodeScope)) {
        refuse(file, `loader destructuring key ${key} at line ${item.node.loc ? item.node.loc.start.line : '?'} is not from a reviewed module namespace`);
      }
    }
  }
  return state;
}

function staticStringValue(node) {
  return node && node.type === 'Literal' && typeof node.value === 'string' ? node.value : null;
}

// Every loader-ish construct in one file, in source order. `literal` is the static specifier when
// the loader argument is a string literal, otherwise null. `occurrence` is one-based PER
// normalized AST digest across the file, exactly as the census recomputes it.
function collectLoaderSites(ast, file) {
  const scopeIndex = buildScopeIndex(ast);
  const nodeScope = scopeIndex.nodeScope;
  const state = { bindings: new Map(), scopeIndex, analysis: { aliasRounds: 0, bindingInsertions: 0 } };
  collectLoaderAliases(ast, file, state, nodeScope);
  const sites = [];

  const push = (node, site) => {
    sites.push({ ...site, node, line: node.loc ? node.loc.start.line : null });
  };

  const visit = (node) => {
    if (node.type === 'CallExpression' || node.type === 'NewExpression') {
      const callee = node.callee;
      const first = node.arguments.length > 0 ? node.arguments[0] : null;
      const pathsArgument = node.arguments.length > 1 ? node.arguments[1] : null;
      if (callee.type === 'Identifier' && callee.name === 'importScripts') {
        push(node, { kind: 'importScripts', literal: staticStringValue(first), hasPathsOption: false });
        return;
      }
      if (callee.type === 'Identifier' && callee.name === 'eval') {
        push(node, { kind: 'forbidden-eval', literal: null, hasPathsOption: false });
        return;
      }
      if (callee.type === 'Identifier' && FORBIDDEN_FUNCTION_CONSTRUCTORS.includes(callee.name)) {
        push(node, { kind: 'forbidden-function-constructor', literal: null, hasPathsOption: false });
        return;
      }
      const kind = loaderValueKind(callee, state, nodeScope);
      if (kind === 'require' || kind === 'moduleRequire' || kind === 'moduleLoad') {
        if (kind === 'require') {
          const direct = callee.type === 'Identifier' && callee.name === 'require';
          push(node, { kind: direct ? 'require' : 'alias-require', literal: staticStringValue(first), hasPathsOption: false });
        } else {
          push(node, { kind: 'forbidden-module-loader', literal: staticStringValue(first), hasPathsOption: false });
        }
      } else if (kind === 'requireResolve') {
        push(node, {
          kind: 'require.resolve',
          literal: staticStringValue(first),
          hasPathsOption: Boolean(pathsArgument),
          pathsExpression: pathsArgument,
        });
      } else if (kind === 'createRequire') {
        // A `createRequire(anchor)` construction is always a site: whether it is spelled with a
        // bound identifier, an ESM renamed import, or a namespace member (`ns.createRequire`).
        push(node, { kind: 'createRequire', literal: staticStringValue(first), hasPathsOption: false });
      } else if (kind === 'mixed') {
        push(node, { kind: 'forbidden-mixed-loader', literal: staticStringValue(first), hasPathsOption: false });
      } else if (kind === 'unreviewed-member') {
        push(node, { kind: 'forbidden-unreviewed-loader-member', literal: staticStringValue(first), hasPathsOption: false });
      } else if (kind !== 'moduleNamespace') {
        // The callee is not a recognised loader. A DIRECT recognised Node loader FUNCTION value
        // handed to it as an argument transfers the real loader into an unclassifiable callback
        // (`invoke(require)`, `(function (require) { … })(require)`), which would otherwise leave no
        // trace at all once the parameter itself is correctly treated as a local. Refuse the
        // transfer instead of propagating the loader through arbitrary callbacks.
        //
        // Only a loader FUNCTION is refused here. Passing the module namespace object around
        // (`factory(module)`) is ordinary CommonJS and is not a load.
        for (const argument of node.arguments) {
          const argumentKind = loaderValueKind(argument, state, nodeScope);
          if (argumentKind && argumentKind !== 'moduleNamespace') {
            push(node, { kind: 'forbidden-loader-argument', literal: null, hasPathsOption: false });
            return;
          }
        }
      }
      // A call through the module namespace object itself is not a load.
      return;
    }
    if (node.type === 'ImportExpression') {
      push(node, { kind: 'import', literal: staticStringValue(node.source), hasPathsOption: false });
      return;
    }
    if (node.type === 'ImportDeclaration'
      || (node.type === 'ExportNamedDeclaration' && node.source)
      || (node.type === 'ExportAllDeclaration' && node.source)) {
      push(node, { kind: 'static-import', literal: staticStringValue(node.source), hasPathsOption: false });
    }
  };

  const descend = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const entry of node) descend(entry);
      return;
    }
    if (typeof node.type !== 'string') return;
    visit(node);
    for (const key of Object.keys(node)) {
      if (['loc', 'start', 'end', 'raw'].includes(key) || isScopeMetadataKey(key)) continue;
      const value = node[key];
      if (value && typeof value === 'object') descend(value);
    }
  };
  descend(ast);

  const counters = new Map();
  for (const site of sites) {
    const digest = expressionDigest(site.node);
    const next = (counters.get(digest) || 0) + 1;
    counters.set(digest, next);
    site.expressionAstSha256 = digest;
    site.occurrence = next;
    site.file = file;
  }
  for (const site of sites) {
    delete site.node;
  }
  return { sites, state };
}

// ---------------------------------------------------------------------------
// payload enumeration
// ---------------------------------------------------------------------------

function enumeratePayloadFiles(payloadRoot) {
  const files = [];
  const symlinks = [];
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const entryPath = path.join(directory, entry.name);
      const relative = normalizeRelative(path.relative(payloadRoot, entryPath));
      if (entry.isSymbolicLink()) {
        symlinks.push(relative);
        continue;
      }
      if (entry.isDirectory()) {
        if (SKIPPED_DIRECTORY_NAMES.includes(entry.name)) continue;
        walk(entryPath);
        continue;
      }
      if (entry.isFile()) files.push(relative);
    }
  };
  walk(payloadRoot);
  files.sort();
  symlinks.sort();
  return { files, symlinks };
}

function isProductSourceFile(relative) {
  return PRODUCT_SOURCE_EXTENSIONS.includes(path.posix.extname(relative));
}

// ---------------------------------------------------------------------------
// node resolution over the candidate payload (never the checkout)
// ---------------------------------------------------------------------------

// Canonical relative-path containment. Returns a refusal reason, or null when the path is a
// normalized, contained, payload-relative path. Checked BEFORE any filesystem access, so a policy
// read root can never reach outside the candidate.
function pathContainmentReason(payloadRoot, candidateRelative, { allowDot = false } = {}) {
  if (typeof candidateRelative !== 'string' || candidateRelative === '') return 'must be a non-empty string';
  if (allowDot && candidateRelative === '.') return null;
  if (candidateRelative === '.') return 'must not use . (only an explicit installation-root field may)';
  if (path.posix.isAbsolute(candidateRelative) || /^[A-Za-z]:[\\/]/u.test(candidateRelative)) {
    return `must not be absolute (${candidateRelative})`;
  }
  if (candidateRelative.includes('\\')) return `must use / separators (${candidateRelative})`;
  if (candidateRelative.endsWith('/')) return `must not have a trailing separator (${candidateRelative})`;
  if (path.posix.normalize(candidateRelative) !== candidateRelative) return `must be a normalized path (${candidateRelative})`;
  for (const segment of candidateRelative.split('/')) {
    if (segment === '.' || segment === '..') return `must not contain a . or .. segment (${candidateRelative})`;
    if (!PATH_SEGMENT.test(segment)) return `has a non-canonical path segment ${JSON.stringify(segment)}`;
  }
  const absolute = path.join(payloadRoot, candidateRelative);
  if (!isContained(payloadRoot, absolute)) return `escapes the payload root (${candidateRelative})`;
  return null;
}

function payloadEntryKind(payloadRoot, candidateRelative) {
  const absolute = path.join(payloadRoot, candidateRelative);
  let stat;
  try {
    stat = fs.lstatSync(absolute);
  } catch {
    return null;
  }
  if (stat.isSymbolicLink()) return 'symlink';
  if (stat.isFile()) return 'file';
  if (stat.isDirectory()) return 'directory';
  return 'other';
}

// Node CommonJS LOAD_AS_FILE: the exact path, then .js/.json/.node only.
function loadAsPayloadFile(payloadRoot, candidateRelative) {
  const exact = payloadEntryKind(payloadRoot, candidateRelative);
  if (exact === 'symlink') return { symlink: candidateRelative };
  if (exact === 'file') return { target: candidateRelative };
  for (const extension of COMMONJS_EXTENSIONS) {
    const candidate = `${candidateRelative}${extension}`;
    const kind = payloadEntryKind(payloadRoot, candidate);
    if (kind === 'symlink') return { symlink: candidate };
    if (kind === 'file') return { target: candidate };
  }
  return null;
}

// Node CommonJS LOAD_INDEX: index.js / index.json / index.node.
function loadPayloadIndex(payloadRoot, candidateRelative) {
  for (const extension of COMMONJS_EXTENSIONS) {
    const index = path.posix.join(candidateRelative, `index${extension}`);
    const kind = payloadEntryKind(payloadRoot, index);
    if (kind === 'symlink') return { symlink: index };
    if (kind === 'file') return { target: index };
  }
  return null;
}

// Raw absolute spellings are rejected BEFORE any join: `path.join(pkg, '/outside.js')` would
// otherwise silently turn an absolute specifier into a payload-relative shadow path and admit a
// load Node would never perform.
function rawAbsolutePathReason(value) {
  if (typeof value !== 'string' || value === '') return null;
  if (value.startsWith('/')) return 'is an absolute POSIX path';
  if (/^[A-Za-z]:[\\/]/u.test(value)) return 'is an absolute Windows drive path';
  if (value.startsWith('\\\\')) return 'is an absolute UNC path';
  return null;
}

// Node CommonJS LOAD_AS_DIRECTORY, exactly as Node 24.22 implements it (tryPackage):
//   1. `main` falsy .................. LOAD_INDEX(X)
//   2. `main` truthy non-string ...... throw (invalid package config)
//   3. `main` string: LOAD_AS_FILE(M), then LOAD_INDEX(M)
//   4. either of those fails ......... LOAD_INDEX(X) (Node's deprecated-but-real fallback)
// `main` is never followed into another package.json: there is no recursive main traversal.
//
// Containment is deliberate policy layered on top: `main` is inspected as a RAW value first, so an
// absolute `main` refuses instead of being shadowed into the payload, and a `main` that resolves
// outside the payload refuses even when the package has its own index.
function loadAsPayloadDirectory(payloadRoot, candidateRelative) {
  const manifestRelative = path.posix.join(candidateRelative, 'package.json');
  const manifestKind = payloadEntryKind(payloadRoot, manifestRelative);
  if (manifestKind === 'symlink') return { symlink: manifestRelative };
  if (manifestKind === 'file') {
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(path.join(payloadRoot, manifestRelative), 'utf8'));
    } catch (error) {
      return { error: `invalid JSON in ${manifestRelative} (${error.message})` };
    }
    if (!isPlainObject(manifest)) return { error: `${manifestRelative} is not a JSON object` };
    const main = manifest.main;
    if (typeof main === 'string' && main !== '') {
      const rawAbsolute = rawAbsolutePathReason(main);
      if (rawAbsolute) return { error: `${manifestRelative} main ${main} ${rawAbsolute}` };
      const mainRelative = path.posix.normalize(path.posix.join(candidateRelative, main));
      const containment = pathContainmentReason(payloadRoot, mainRelative);
      if (containment) return { error: `${manifestRelative} main ${main} ${containment}` };
      const asFile = loadAsPayloadFile(payloadRoot, mainRelative);
      if (asFile) return asFile;
      const mainIndex = loadPayloadIndex(payloadRoot, mainRelative);
      if (mainIndex) return mainIndex;
      // Contained but unresolvable: Node falls through to the package's own index.
      return loadPayloadIndex(payloadRoot, candidateRelative);
    }
    if (main !== undefined && main !== null && main !== false && main !== 0 && main !== '') {
      return { error: `${manifestRelative} has a non-string main` };
    }
  }
  return loadPayloadIndex(payloadRoot, candidateRelative);
}

function resolveRelativePayloadPath(payloadRoot, importerRelative, specifier, { esm = false } = {}) {
  const importerDirectory = path.posix.dirname(importerRelative);
  const joined = path.posix.normalize(path.posix.join(importerDirectory, specifier));
  const containment = pathContainmentReason(payloadRoot, joined, { allowDot: false });
  if (containment) return { target: null, attempted: joined, escaped: joined.startsWith('..'), reason: `relative load ${specifier} ${containment}` };
  if (esm) {
    // Node ESM performs NO extension search and NO directory resolution: the specifier must name
    // the exact file. A directory or an implicit extension is refused rather than guessed.
    const kind = payloadEntryKind(payloadRoot, joined);
    if (kind === 'file') return { target: joined, attempted: joined };
    if (kind === 'symlink') return { target: null, attempted: joined, reason: `ES module ${specifier} resolves to a symlink (${joined})` };
    if (kind === 'directory') {
      return { target: null, attempted: joined, reason: `ES module ${specifier} names a directory, which Node ESM does not resolve (${joined})` };
    }
    return { target: null, attempted: joined, reason: `ES module ${specifier} does not name an exact payload file (${joined})` };
  }
  const asFile = loadAsPayloadFile(payloadRoot, joined);
  if (asFile && asFile.symlink) {
    return { target: null, attempted: joined, reason: `relative load ${specifier} resolves to a symlink (${asFile.symlink})` };
  }
  if (asFile) return { target: asFile.target, attempted: joined };
  const asDirectory = loadAsPayloadDirectory(payloadRoot, joined);
  if (asDirectory && asDirectory.symlink) {
    return { target: null, attempted: joined, reason: `relative load ${specifier} resolves to a symlink (${asDirectory.symlink})` };
  }
  if (asDirectory && asDirectory.error) {
    return { target: null, attempted: joined, reason: `relative load ${specifier} ${asDirectory.error}` };
  }
  if (asDirectory) return { target: asDirectory.target, attempted: joined };
  return { target: null, attempted: joined };
}

// These forms are explicit reviewed contracts, never admitted by the ordinary rules: a browser
// classic script, an aliased/`createRequire` loader, a search-root resolver, and an explicit
// relative `node_modules` candidate.
function needsContractSite(site) {
  return site.literal === null
    || site.kind === 'importScripts'
    || site.kind === 'alias-require'
    || site.kind === 'createRequire'
    || (site.kind === 'require.resolve' && site.hasPathsOption)
    || (site.kind === 'require' && typeof site.literal === 'string' && site.literal.includes('/node_modules/'));
}

// Ordinary (non-contract) literal resolution. Returns { admitted: true, target } when the default Node
// rules already prove the load -- a payload file, or a relative load naming a reviewed absent owner
// overlay (`optional_absent_owner_overlay`) -- else { admitted: false, reason } (null: needs a policy record).
function literalSiteAdmission(payload, fileRelative, site, manifestCache, declaredAbsent = []) {
  const specifier = site.literal;
  if (typeof specifier !== 'string' || specifier === '') return { admitted: false, reason: null };
  if (specifier.startsWith('node:')) {
    if (!Module.isBuiltin(specifier)) return { admitted: false, reason: `unknown node: builtin ${specifier}` };
    return { admitted: true };
  }
  if (Module.isBuiltin(specifier)) return { admitted: true };
  if (path.posix.isAbsolute(specifier) || /^[A-Za-z]:[\\/]/u.test(specifier)) return { admitted: false, reason: null };
  if (specifier.startsWith('./node_modules/') || specifier.includes('/node_modules/')) {
    // An explicit relative node_modules candidate is an installed-package claim, not a bundled
    // path: it needs a reviewed contract naming the package identity at that installation root.
    return { admitted: false, reason: null };
  }
  const esm = site.kind === 'static-import' || site.kind === 'import';
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    const resolved = resolveRelativePayloadPath(payload, fileRelative, specifier, { esm });
    if (resolved.target || declaredAbsent.some((record) => record.disposition === 'optional_absent_owner_overlay' && record.path === resolved.attempted)) return { admitted: true, target: resolved.target };
    return { admitted: false, reason: resolved.reason || `relative load ${specifier} does not resolve to a contained payload file (tried ${resolved.attempted})` };
  }
  const admission = bareDeclarationAdmission(payload, fileRelative, specifier, manifestCache);
  if (admission.admitted) return { admitted: true, target: admission.packageJson };
  return { admitted: false, reason: null };
}

function readManifest(payloadRoot, directory, cache) {
  const relative = directory === '.' || directory === '' ? 'package.json' : `${directory}/package.json`;
  if (cache.has(relative)) return cache.get(relative);
  // Defense in depth at the read boundary: even if a caller forgot to validate a policy read
  // root, no manifest outside the candidate is ever opened.
  requireCanonicalRelativePath(relative, `package manifest for ${JSON.stringify(directory)}`, { root: payloadRoot });
  const absolute = path.join(payloadRoot, relative);
  if (!isContained(payloadRoot, absolute)) {
    refuse(relative, 'package manifest read would escape the payload root');
  }
  let manifest = null;
  if (fs.existsSync(absolute)) {
    try {
      manifest = JSON.parse(fs.readFileSync(absolute, 'utf8'));
    } catch (error) {
      refuse(relative, `package.json is not valid JSON (${error.message})`);
    }
  }
  cache.set(relative, manifest);
  return manifest;
}

function importerAncestorDirectories(fileRelative) {
  const directories = [];
  let directory = path.posix.dirname(fileRelative);
  while (true) {
    directories.push(directory);
    if (directory === '.' || directory === '') break;
    const parent = path.posix.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return directories;
}

// A bare package/subpath load is admitted ONLY by a production/optional declaration in a real
// importer-directory Node ancestor package.json inside the payload. Peer/dev declarations and
// declarations in sibling packages do not admit it.
function bareDeclarationAdmission(payloadRoot, fileRelative, specifier, cache) {
  const name = packageNameOf(specifier);
  const attempted = [];
  for (const directory of importerAncestorDirectories(fileRelative)) {
    const manifest = readManifest(payloadRoot, directory, cache);
    if (!manifest) {
      attempted.push(`${directory}/package.json (absent)`);
      continue;
    }
    for (const field of DEPENDENCY_FIELDS) {
      const declared = manifest[field];
      if (isPlainObject(declared) && Object.hasOwn(declared, name)) {
        return {
          admitted: true,
          packageJson: directory === '.' ? 'package.json' : `${directory}/package.json`,
          field,
          name,
          range: declared[name],
        };
      }
    }
    attempted.push(`${directory}/package.json (no ${name} in ${DEPENDENCY_FIELDS.join('/')})`);
  }
  return { admitted: false, name, attempted };
}


// Canonical, contained, payload-relative. Strictly rejects `..`, absolute paths, `a/./b`, `a//b`,
// a trailing separator and a bare `.`; '.' is admitted only where the field names an explicit
// installation root. This runs BEFORE any filesystem access.
function requireCanonicalRelativePath(value, subject, { allowDot = false, root = null } = {}) {
  if (typeof value !== 'string') refuse(subject, `is not a string (${JSON.stringify(value)})`);
  if (allowDot && value === '.') return value;
  if (value === '.') refuse(subject, "may use '.' only in an explicit installation-root field");
  if (path.posix.isAbsolute(value) || /^[A-Za-z]:[\\/]/u.test(value)) {
    refuse(subject, `must not be an absolute path (${value})`);
  }
  if (value.includes('\\')) refuse(subject, `must use / separators (${value})`);
  if (value.endsWith('/')) refuse(subject, `must not have a trailing separator (${value})`);
  if (path.posix.normalize(value) !== value) refuse(subject, `must be a normalized path (${value})`);
  for (const segment of value.split('/')) {
    // Explicit: a `.` or `..` segment is refused in EVERY field, whatever the root argument is.
    // The segment character class alone allows dots, so this cannot be left to the pattern.
    if (segment === '.' || segment === '..') refuse(subject, `must not contain a . or .. segment (${value})`);
    if (!PATH_SEGMENT.test(segment)) refuse(subject, `has a non-canonical path segment ${JSON.stringify(segment)} in ${value}`);
  }
  if (root && !isContained(root, path.join(root, value))) refuse(subject, `escapes the payload root (${value})`);
  return value;
}

module.exports = {
  PRODUCT_SOURCE_EXTENSIONS,
  COMMONJS_EXTENSIONS,
  SKIPPED_DIRECTORY_NAMES,
  PATH_SEGMENT,
  DEPENDENCY_FIELDS,
  PARSER_ANCHORS,
  sha256Hex,
  clean,
  expressionDigest,
  normalizeRelative,
  isContained,
  isPlainObject,
  refusal,
  refuse,
  packageNameOf,
  sortedUnique,
  loadParser,
  parseModuleSource,
  collectLoaderSites,
  enumeratePayloadFiles,
  isProductSourceFile,
  pathContainmentReason,
  payloadEntryKind,
  loadAsPayloadFile,
  loadPayloadIndex,
  rawAbsolutePathReason,
  loadAsPayloadDirectory,
  resolveRelativePayloadPath,
  needsContractSite,
  literalSiteAdmission,
  readManifest,
  importerAncestorDirectories,
  bareDeclarationAdmission,
  requireCanonicalRelativePath,
};
