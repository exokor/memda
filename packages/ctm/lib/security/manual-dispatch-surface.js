'use strict';

const path = require('node:path');

// The POST-AUTH, hand-written dispatchers.
//
// lib/api-router.js owns the registered route table, so lib/security/route-surface.js could enumerate
// it. But server/parts/11-authorize-ws.js `_dispatchAuthorizedApiRequest` hands the request to four
// hand-written handlers that never register a route — `S.handlePromptApi`, `S.handleReviewApi`,
// `S.handleFeedbackApi` and `runtimeDev.handleApi` — and those answer a request surface no census
// listed. This module is that missing half: a deterministic AST walk (acorn) of each dispatcher's own
// `if` chain, so a branch added without a matrix row fails the completeness test by name instead of
// silently widening the un-authenticated (or under-documented) surface.
//
// What the walk reads, and nothing else:
//   * a comparison of the REQUEST PATH variable against a string / no-substitution template literal
//     (`p === '/api/settings'`)                       -> kind 'exact'
//   * a prefix test                               (`p.startsWith('/api/feedback')`) -> kind 'prefix'
//   * a suffix test                               (`p.endsWith('/poll')`)           -> kind 'regex'
//   * a regex literal tested against the path variable (`p.match(/^\/api\/prompts\/\d+$/)`,
//     `/^…$/.test(p)`, `/^…$/.exec(p)`)                                              -> kind 'regex'
//   * a template literal with substitutions compared against it (`p === \`/api/feedback/${id}\``)
//     is read as the regex its own `[^/]+` shape implies                              -> kind 'regex'
//   * the METHOD, read from the same condition (`m === 'PUT'`, `req.method === 'POST'`,
//     `(m === 'PUT' || m === 'POST')`), inherited from an enclosing `if` when the branch itself
//     names none, and '*' when nothing names one.
//
// The path/method variables are bound from the dispatcher's own declarations (`const p =
// url.pathname`, `const m = req.method`) and from `url.pathname` / `req.method` used directly, so the
// walk reads the variable the file actually dispatches on. A negated test (`!p.startsWith(...)`,
// `p !== '/api/x'`, `!match`) is a GATE, not a branch: it is skipped, and the branches it guards are
// enumerated on their own.
//
// This is a census, not a router: it never executes the dispatcher, never binds a port and never
// touches the DB. Everything is derived from the source TEXT of the files named in MANUAL_DISPATCHERS.
//
// That text is an INPUT, not something this module goes and fetches: it performs no filesystem I/O of
// its own — no `fs.readFileSync` may be added under lib/ (bin/main-thread-lint.js's ratchet, which
// lib/main-thread-lint-exemptions.json gates), and a pure `source text -> routes` function is the
// better seam anyway — so the TEST and the GENERATOR (neither of which is linted for a main-thread sync
// read) hand it the bytes, exactly the way tests/route-auth-coverage.test.js reads its own sources.

// Loaded only when a walk actually runs, so a caller that only reads the pinned dispatcher list never
// pays for (or depends on) the parser.
let acornModule = null;
function acorn() {
  if (!acornModule) acornModule = require('acorn');
  return acornModule;
}

// --- A4 split support ------------------------------------------------------------------------------
//
// A file tools/split-section.js has split (docs/contributing/split-files.md) keeps only a generated
// `// @a4-link-begin .. // @a4-link-end` block naming its part files, and the `if` chain the walk wants
// lives in a PART, not the entry: api-prompts.js is a thin link shim over server/api-prompts/part-NN.js.
// The dispatcher's census IDENTITY stays the entry the MANUAL_DISPATCHERS row names
// (`api-prompts.js#handlePromptApi`), so a future split never renames a matrix row — only WHICH FILE
// the branch was read from (`sourceFile`) and its line within that file change.
//
// Pure text, no I/O of its own: lib/** may not add a main-thread sync read (bin/main-thread-lint.js's
// ratchet), so the caller reads the parts named here and hands them back in the same `sources` map,
// exactly as it reads the entry. Mirrors tools/lib/a4-virtual.js's DEFINE_RE — that module is a tools/
// module that DOES read the filesystem, so lib/ re-derives the one directive it needs rather than
// reach across the package boundary for it.
const A4_LINK_BEGIN = '// @a4-link-begin';
const A4_LINK_END = '// @a4-link-end';
const A4_DEFINE_RE = /^srv\.\$define\('([A-Za-z0-9_./-]+)',\s*require\('([^']+)'\)\);$/;

// The part files `entrySource` links, as paths relative to the CTM root (the same key space
// MANUAL_DISPATCHERS uses), in link order. A non-split file links nothing and returns [].
function a4LinkedPartFiles(entryFile, entrySource) {
  if (typeof entrySource !== 'string') return [];
  const lines = entrySource.split('\n');
  const begin = lines.findIndex((line) => line.startsWith(A4_LINK_BEGIN));
  if (begin < 0) return [];
  const end = lines.indexOf(A4_LINK_END, begin);
  if (end < 0) return [];
  const dir = path.posix.dirname(String(entryFile).replace(/\\/g, '/'));
  const files = [];
  for (let i = begin; i <= end; i += 1) {
    const match = A4_DEFINE_RE.exec(lines[i].trim());
    if (!match) continue;
    const spec = match[2];
    const resolved = path.posix.normalize(path.posix.join(dir, spec.endsWith('.js') ? spec : `${spec}.js`));
    if (!files.includes(resolved)) files.push(resolved);
  }
  return files;
}

// --- The dispatchers -------------------------------------------------------------------------------
//
// `handler` is the census identity of the dispatcher (the file the branch lives in, then the function
// that owns the branch), exactly as `api-prompts.js#handlePromptApi` reads. `note` records something a
// reviewer needs in order to trust the rows: why a dispatcher is only reachable through another one, or
// a route the walk cannot spell out in full.
const MANUAL_DISPATCHERS = Object.freeze([
  {
    id: 'api-prompts',
    handler: 'api-prompts.js#handlePromptApi',
    file: 'api-prompts.js',
    function: 'handlePromptApi',
  },
  {
    id: 'api-reviews',
    handler: 'api-reviews.js#handleReviewApi',
    file: 'api-reviews.js',
    function: 'handleReviewApi',
  },
  {
    id: 'review-owner-route',
    handler: 'lib/review-owner-route.js#REVIEW_ROUTE_TABLE',
    file: 'lib/review-owner-route.js',
    table: 'REVIEW_ROUTE_TABLE',
    note: 'the closed cross-box ownership table api-reviews.js#handleReviewApi consults first (lib/review-owner-route.js): a row here means the owning box answers, or a LOCAL-ONLY / refuse-remote key is classified; a key missing from the table never forwards',
  },
  {
    id: 'review-sources',
    handler: 'lib/review-sources-api.js#handleReviewSourcesRoutes',
    file: 'lib/review-sources-api.js',
    function: 'handleReviewSourcesRoutes',
    note: 'called by api-reviews.js#handleReviewApi before its own chain; delegates to lib/review-tree-api.js, lib/review-documents-api.js and lib/review-file-write-api.js',
  },
  {
    id: 'review-tree',
    handler: 'lib/review-tree-api.js#handleReviewTreeRoutes',
    file: 'lib/review-tree-api.js',
    function: 'handleReviewTreeRoutes',
  },
  {
    id: 'review-documents',
    handler: 'lib/review-documents-api.js#handleReviewDocumentsRoutes',
    file: 'lib/review-documents-api.js',
    function: 'handleReviewDocumentsRoutes',
  },
  {
    id: 'review-file-write',
    handler: 'lib/review-file-write-api.js#handleReviewFileWriteRoutes',
    file: 'lib/review-file-write-api.js',
    function: 'handleReviewFileWriteRoutes',
  },
  {
    id: 'feedback',
    handler: 'lib/feedback-api.js#handleFeedbackApi',
    file: 'lib/feedback-api.js',
    function: 'handleFeedbackApi',
  },
  {
    id: 'runtime-dev',
    handler: 'server/parts/15-runtime-dev.js#handleApi',
    file: 'server/parts/15-runtime-dev.js',
    function: 'handleApi',
    note: 'last handler in the chain; dispatches no /api path of its own beyond its delegates below — the lib/api-router.js registry it calls first is already enumerated as surface http-api',
  },
  {
    id: 'ctm-session-context',
    handler: 'lib/ctm-session-context-api.js#handleCtmSessionContextApi',
    file: 'lib/ctm-session-context-api.js',
    function: 'handleCtmSessionContextApi',
    note: 'reached from server/parts/15-runtime-dev.js#handleApi',
  },
  {
    id: 'browser-host',
    handler: 'lib/browser-host-api.js#createBrowserHostApi.handle',
    file: 'lib/browser-host-api.js',
    container: 'createBrowserHostApi',
    function: 'handle',
    note: 'reached from server/parts/15-runtime-dev.js#handleApi, which dispatches it BEFORE the /api path chain; authenticates its own per-spawn bearer token (the module\'s own equalToken), which no lib/auth-rules row describes',
  },
  {
    id: 'runtime-goal',
    handler: 'lib/runtime-goal-api.js#createRuntimeGoalApi.handle',
    file: 'lib/runtime-goal-api.js',
    container: 'createRuntimeGoalApi',
    function: 'handle',
    note: 'reached from server/parts/15-runtime-dev.js#handleApi; steps the SAME rules the /api/internal/runtime-interactions/ spelling names onto the /api/memda/coding/interactions/ browser prefix, so one rows set describes both spellings',
  },
  {
    id: 'external-connector-host',
    handler: 'lib/external-connector-host-api.js#createExternalConnectorHostApi.handle',
    file: 'lib/external-connector-host-api.js',
    container: 'createExternalConnectorHostApi',
    function: 'handle',
    note: 'reached from server/parts/15-runtime-dev.js#handleApi; authenticates its own per-spawn bearer token (the module\'s own equalToken), which no lib/auth-rules row describes',
  },
]);

// A call on a path value that yields another path value (never a boolean test), so `const routePath =
// url.pathname.replace(...)` is still the request path while `const isBrowser = url.pathname.startsWith(`
// `...')` is not.
const PATH_MUTATORS = new Set([
  'replace', 'slice', 'substring', 'substr', 'trim', 'toLowerCase', 'toUpperCase', 'normalize', 'toString',
]);

const METHOD_PREFIXES = new Set(['req', 'request', 'httpReq']);

// --- AST helpers -----------------------------------------------------------------------------------

function walk(node, visit) {
  if (!node || typeof node.type !== 'string') return;
  visit(node);
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
    const value = node[key];
    if (Array.isArray(value)) {
      for (const child of value) if (child && typeof child.type === 'string') walk(child, visit);
    } else if (value && typeof value.type === 'string') {
      walk(value, visit);
    }
  }
}

// The function the row names, or the refusal message when this source does not carry it (a split entry
// keeps none of its branch text — dispatcherRoutes tries the entry then each A4-linked part, and only
// the last failure is raised). The message is kept byte-identical to the pre-split refusal.
function findFunction(program, spec) {
  let root = program;
  if (spec.container) {
    let container = null;
    walk(program, (node) => {
      if (!container && node.type === 'FunctionDeclaration' && node.id && node.id.name === spec.container) container = node;
    });
    if (!container) return { error: `${spec.file}: no function ${spec.container}()` };
    root = container;
  }
  let target = null;
  walk(root, (node) => {
    if (!target && node.type === 'FunctionDeclaration' && node.id && node.id.name === spec.function) target = node;
  });
  if (!target) return { error: `${spec.file}: no function ${spec.function}()` };
  return { node: target };
}

function isRegexLiteral(node) {
  return !!node && node.type === 'Literal' && node.regex && typeof node.regex.pattern === 'string';
}

function isPlainString(node) {
  return !!node && node.type === 'Literal' && typeof node.value === 'string' && !node.regex;
}

function isPathExpr(node, aliases) {
  if (!node) return false;
  if (node.type === 'Identifier') return aliases.has(node.name);
  return node.type === 'MemberExpression' && !node.computed
    && node.object.type === 'Identifier' && node.object.name === 'url'
    && node.property.type === 'Identifier' && node.property.name === 'pathname';
}

function isMethodExpr(node, methodAliases) {
  if (!node) return false;
  if (node.type === 'Identifier') return methodAliases.has(node.name);
  return node.type === 'MemberExpression' && !node.computed
    && node.object.type === 'Identifier' && METHOD_PREFIXES.has(node.object.name)
    && node.property.type === 'Identifier' && node.property.name === 'method';
}

// A no-substitution template literal is a string; one WITH substitutions is the regex a client sends
// (`/api/feedback/<id>/submit`), with each substitution read as one non-slash path segment.
function literalOrTemplateSource(node) {
  if (isPlainString(node)) return { kind: 'literal', value: node.value };
  if (node && node.type === 'TemplateLiteral') {
    if (node.expressions.length === 0) return { kind: 'literal', value: node.quasis.map((q) => q.value.cooked).join('') };
    let out = '';
    for (let i = 0; i < node.quasis.length; i += 1) {
      out += escapeRegExp(node.quasis[i].value.cooked || '');
      if (i < node.expressions.length) out += '[^/]+';
    }
    return { kind: 'regex', value: `^${out}$` };
  }
  return null;
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// --- Binding the request path / method variables ----------------------------------------------------

function classifyBinding(init, aliases, methodAliases) {
  if (!init) return null;
  if (isPathExpr(init, aliases)) return { kind: 'path' };
  if (isMethodExpr(init, methodAliases)) return { kind: 'method' };
  if (init.type === 'CallExpression' && init.callee.type === 'MemberExpression' && !init.callee.computed
    && init.callee.property.type === 'Identifier' && PATH_MUTATORS.has(init.callee.property.name)
    && isPathExpr(init.callee.object, aliases)) return { kind: 'path' };
  if (init.type === 'ConditionalExpression') {
    const a = classifyBinding(init.consequent, aliases, methodAliases);
    const b = classifyBinding(init.alternate, aliases, methodAliases);
    if (a && b && a.kind === b.kind) return a;
  }
  return null;
}

function regexBindingOf(init, aliases) {
  if (!init || init.type !== 'CallExpression' || init.callee.type !== 'MemberExpression' || init.callee.computed) return null;
  const property = init.callee.property.type === 'Identifier' ? init.callee.property.name : '';
  const args = init.arguments || [];
  if (property === 'match' && isPathExpr(init.callee.object, aliases) && isRegexLiteral(args[0])) {
    return args[0].regex.pattern;
  }
  if ((property === 'exec' || property === 'test') && isRegexLiteral(init.callee.object) && isPathExpr(args[0], aliases)) {
    return init.callee.object.regex.pattern;
  }
  return null;
}

// The path aliases (`p`, `routePath`), method aliases (`m`) and regex-match variables (`queueMatch`)
// a dispatcher declares. Resolved to a fixpoint so a derived alias (`routePath = url.pathname.replace(…)`)
// is recognised after the alias it is derived from.
function buildBindings(fnNode) {
  const aliases = new Set();
  const methodAliases = new Set();
  const matchVars = new Map();
  const declarators = [];
  walk(fnNode, (node) => { if (node.type === 'VariableDeclarator') declarators.push(node); });

  let changed = true;
  while (changed) {
    changed = false;
    for (const declarator of declarators) {
      if (!declarator.id || declarator.id.type !== 'Identifier') continue;
      const name = declarator.id.name;
      if (aliases.has(name) || methodAliases.has(name) || matchVars.has(name)) continue;
      const binding = classifyBinding(declarator.init, aliases, methodAliases);
      if (binding && binding.kind === 'path') { aliases.add(name); changed = true; continue; }
      if (binding && binding.kind === 'method') { methodAliases.add(name); changed = true; continue; }
      const pattern = regexBindingOf(declarator.init, aliases);
      if (pattern) { matchVars.set(name, pattern); changed = true; }
    }
  }
  return { aliases, methodAliases, matchVars };
}

// --- Reading one condition --------------------------------------------------------------------------

function collectCondition(node, bindings) {
  const paths = [];
  const methods = [];
  const seenRegex = new Set();

  const pushRegex = (pattern, line) => {
    if (seenRegex.has(pattern)) return;
    seenRegex.add(pattern);
    paths.push({ kind: 'regex', value: pattern, line });
  };

  const visit = (expr) => {
    if (!expr) return;
    const line = expr.loc ? expr.loc.start.line : 0;
    switch (expr.type) {
      case 'LogicalExpression':
        visit(expr.left);
        visit(expr.right);
        return;
      case 'UnaryExpression':
        // `!p.startsWith(...)`, `p !== '/api/x'`, `!match`: a GATE that keeps this branch out, never a
        // branch of its own. The branches it guards are enumerated where they are written.
        return;
      case 'BinaryExpression': {
        if (expr.operator === '===' || expr.operator === '==') {
          // Either operand order (`p === '/api/x'` and `'/api/x' === p` both dispatch on the path).
          for (const [subject, valueNode] of [[expr.left, expr.right], [expr.right, expr.left]]) {
            if (isPathExpr(subject, bindings.aliases)) {
              const literal = literalOrTemplateSource(valueNode);
              // `p === '/api/settings'` is an exact match; `p === \`/api/feedback/${id}\`` is the regex
              // its own shape implies. A non-literal comparison (`p === someVar`) tells us nothing.
              if (literal) paths.push({ kind: literal.kind === 'literal' ? 'exact' : 'regex', value: literal.value, line });
              return;
            }
            if (isMethodExpr(subject, bindings.methodAliases)) {
              const literal = literalOrTemplateSource(valueNode);
              if (literal && literal.kind === 'literal') methods.push(literal.value.toUpperCase());
              return;
            }
          }
        }
        // Neither side named the request as a whole: a capture group of a path regex may still be what
        // this branch selects on (`match[2] === 'navigate'`), so read both operands.
        visit(expr.left);
        visit(expr.right);
        return;
      }
      case 'Identifier': {
        const pattern = bindings.matchVars.get(expr.name);
        if (pattern) pushRegex(pattern, line);
        return;
      }
      case 'MemberExpression': {
        // `match[2] === 'navigate'`: the branch is selected by a capture of a regex already run on the
        // request path, so the route is that regex.
        if (expr.object.type === 'Identifier' && bindings.matchVars.has(expr.object.name)) {
          pushRegex(bindings.matchVars.get(expr.object.name), line);
        }
        return;
      }
      case 'CallExpression': {
        const callee = expr.callee;
        if (!callee || callee.type !== 'MemberExpression' || callee.computed) return;
        const property = callee.property.type === 'Identifier' ? callee.property.name : '';
        const args = expr.arguments || [];
        if (property === 'match' && isPathExpr(callee.object, bindings.aliases) && isRegexLiteral(args[0])) {
          pushRegex(args[0].regex.pattern, line);
          return;
        }
        if ((property === 'test' || property === 'exec') && isRegexLiteral(callee.object) && isPathExpr(args[0], bindings.aliases)) {
          pushRegex(callee.object.regex.pattern, line);
          return;
        }
        if ((property === 'startsWith' || property === 'endsWith') && isPathExpr(callee.object, bindings.aliases)) {
          const literal = literalOrTemplateSource(args[0]);
          if (literal && literal.kind === 'literal' && literal.value) {
            paths.push(property === 'startsWith'
              ? { kind: 'prefix', value: literal.value, line }
              : { kind: 'regex', value: `${escapeRegExp(literal.value)}$`, line });
          }
        }
        return;
      }
      default:
    }
  };

  visit(node);
  return { paths, methods };
}

// --- Walking one dispatcher --------------------------------------------------------------------------

function statementListOf(node) {
  if (!node) return [];
  if (node.type === 'BlockStatement') return node.body;
  return [node];
}

// The inverted-gate idiom: `if (!url.pathname.startsWith('/api/feedback')) return false;` — the
// dispatcher's own statement of the surface it owns. The request never falls through to another
// handler, so the prefix IS part of the surface (the handler answers every other subpath itself).
// A test that is not a negated path predicate (`if (m !== 'GET') return …`) yields nothing.
function collectGatePaths(node, bindings) {
  const out = [];
  const visit = (expr) => {
    if (!expr) return;
    const line = expr.loc ? expr.loc.start.line : 0;
    if (expr.type === 'UnaryExpression' && expr.operator === '!') {
      const positive = collectCondition(expr.argument, bindings);
      for (const predicate of positive.paths) out.push(predicate);
      return;
    }
    if (expr.type === 'LogicalExpression' && expr.operator === '&&') {
      visit(expr.left);
      visit(expr.right);
      return;
    }
    if (expr.type === 'BinaryExpression' && (expr.operator === '!==' || expr.operator === '!=')) {
      if (!isPathExpr(expr.left, bindings.aliases)) return;
      const literal = literalOrTemplateSource(expr.right);
      if (literal) out.push({ kind: literal.kind === 'literal' ? 'exact' : 'regex', value: literal.value, line });
    }
  };
  visit(node);
  return out;
}

// A consequent that only leaves the dispatcher (`return false` / `return` / `return undefined`) marks
// the enclosing `if` as a gate rather than a branch.
function returnsFalsey(node) {
  const statements = statementListOf(node);
  if (statements.length !== 1) return false;
  const statement = statements[0];
  if (!statement || statement.type !== 'ReturnStatement') return false;
  if (!statement.argument) return true;
  if (statement.argument.type === 'Literal') return statement.argument.value === false || statement.argument.value === null;
  return statement.argument.type === 'Identifier' && statement.argument.name === 'undefined';
}

// Depth-first over the dispatcher body, carrying the path predicates (and method) an enclosing `if`
// already established: `if (match) { … if (req.method === 'GET') … }` is one route, not two.
function walkStatements(statements, context, bindings, emit) {
  for (const statement of statements) {
    if (statement && statement.type === 'IfStatement' && !statement.alternate && returnsFalsey(statement.consequent)) {
      const gate = collectGatePaths(statement.test, bindings);
      if (gate.length) {
        const methods = context.methods.length ? context.methods : ['*'];
        for (const predicate of gate) {
          for (const method of methods) {
            emit({ method, kind: predicate.kind, path: predicate.value, line: predicate.line });
          }
        }
        continue;
      }
    }
    walkNode(statement, context, bindings, emit);
  }
}

function walkNode(node, context, bindings, emit) {
  if (!node) return;
  // A nested function is not part of this dispatcher's own chain: its branches belong to whatever calls
  // it (a `.then()` body, a helper), so walking into it would report routes this function never picks.
  if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') return;
  if (node.type === 'IfStatement') {
    const own = collectCondition(node.test, bindings);
    const inner = {
      paths: own.paths.length ? own.paths : context.paths,
      methods: own.methods.length ? own.methods : context.methods,
    };
    if (own.paths.length) {
      // A branch with no method predicate of its own answers EVERY method the request line can carry.
      const methods = inner.methods.length ? inner.methods : ['*'];
      for (const predicate of own.paths) {
        for (const method of methods) {
          emit({ method, kind: predicate.kind, path: predicate.value, line: predicate.line });
        }
      }
    }
    walkStatements(statementListOf(node.consequent), inner, bindings, emit);
    walkStatements(statementListOf(node.alternate), inner, bindings, emit);
    return;
  }
  if (node.type === 'BlockStatement') {
    walkStatements(node.body, context, bindings, emit);
    return;
  }
  if (node.type === 'TryStatement') {
    walkStatements(statementListOf(node.block), context, bindings, emit);
    if (node.handler) walkStatements(statementListOf(node.handler.body), context, bindings, emit);
    walkStatements(statementListOf(node.finalizer), context, bindings, emit);
    return;
  }
  if (node.type === 'SwitchStatement') {
    for (const switchCase of node.cases) {
      // `case '/api/x':` is a path predicate in a switch, and there is no method unless the switch is
      // itself inside a method-guarded `if` (read from the enclosing context).
      for (const test of [switchCase.test].filter(Boolean)) {
        const literal = literalOrTemplateSource(test);
        if (!literal) continue;
        for (const method of (context.methods.length ? context.methods : ['*'])) {
          emit({ method, kind: literal.kind === 'literal' ? 'exact' : 'regex', path: literal.value, line: test.loc.start.line });
        }
      }
      walkStatements(switchCase.consequent, context, bindings, emit);
    }
    return;
  }
  // Any other statement may still hold a nested block (a loop, a labelled block); walk it so a branch
  // written inside is never missed. Nothing else contributes a predicate.
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'loc' || key === 'start' || key === 'end') continue;
    const value = node[key];
    if (Array.isArray(value)) {
      for (const child of value) if (child && typeof child.type === 'string') walkNode(child, context, bindings, emit);
    } else if (value && typeof value.type === 'string') {
      walkNode(value, context, bindings, emit);
    }
  }
}

// The closed method/path table a row names (lib/review-owner-route.js REVIEW_ROUTE_TABLE), or null when
// this source does not carry it — dispatcherRoutes tries the entry then each A4-linked part.
function enumerateTable(program, spec) {
  let table = null;
  walk(program, (node) => {
    if (table || node.type !== 'VariableDeclarator') return;
    if (node.id && node.id.type === 'Identifier' && node.id.name === spec.table) table = node.init;
  });
  // A frozen table (`Object.freeze([...])`) is the same table; unwrap the freeze rather than special-case it.
  if (table && table.type === 'CallExpression' && table.callee.type === 'MemberExpression'
    && table.callee.property && table.callee.property.name === 'freeze' && table.arguments.length === 1) {
    table = table.arguments[0];
  }
  if (!table || table.type !== 'ArrayExpression') return null;
  const rows = [];
  for (const element of table.elements) {
    if (!element || element.type !== 'ArrayExpression' || element.elements.length < 2) continue;
    const [methodNode, patternNode] = element.elements;
    if (!isPlainString(methodNode) || !isRegexLiteral(patternNode)) continue;
    rows.push({
      method: methodNode.value.toUpperCase(),
      kind: 'regex',
      path: patternNode.regex.pattern,
      line: patternNode.loc.start.line,
    });
  }
  return rows;
}

function sourceLines(source) {
  return source.split('\n');
}

function anchorFor(lines, line) {
  return String(lines[line - 1] || '').trim();
}

function lookupSource(sources, file) {
  if (sources instanceof Map) return sources.get(file);
  return (sources || {})[file];
}

// The routes one dispatcher answers, read from the FIRST source that carries its function/table: the
// entry named by the row, then each A4-linked part the caller supplied (a split entry keeps none of its
// branch text — see a4LinkedPartFiles). A part the caller did not read is skipped, never guessed at.
function dispatcherRoutes(spec, sources) {
  const entrySource = lookupSource(sources, spec.file);
  if (typeof entrySource !== 'string') {
    throw new Error(`manual-dispatch-surface: no source text for ${spec.file} (${spec.handler}); `
      + 'this module reads no files — pass a Map of dispatcher file -> source');
  }
  const candidates = [spec.file, ...a4LinkedPartFiles(spec.file, entrySource)];

  let routes = null;
  let foundIn = null;
  let lines = null;
  let failure = null;
  for (const file of candidates) {
    const source = lookupSource(sources, file);
    if (typeof source !== 'string') continue; // a part the caller did not read is skipped, not substituted
    const program = acorn().parse(source, {
      ecmaVersion: 'latest',
      sourceType: 'script',
      locations: true,
    });
    if (spec.table) {
      const tableRoutes = enumerateTable(program, spec);
      if (!tableRoutes) { failure = `${spec.file}: no array ${spec.table}`; continue; }
      routes = tableRoutes;
    } else {
      const located = findFunction(program, spec);
      if (!located.node) { failure = located.error; continue; }
      const bindings = buildBindings(located.node);
      const collected = [];
      walkStatements(statementListOf(located.node.body), { paths: [], methods: [] }, bindings,
        (route) => collected.push(route));
      routes = collected;
    }
    foundIn = file;
    lines = sourceLines(source);
    break;
  }
  if (routes === null) throw new Error(failure || `${spec.file}: no function ${spec.function}()`);

  const out = [];
  const seen = new Set();
  for (const route of routes) {
    const key = `${route.method}|${route.kind}|${route.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      dispatcherId: spec.id,
      handler: spec.handler,
      file: spec.file,
      sourceFile: foundIn,
      method: route.method,
      kind: route.kind,
      path: route.path,
      line: route.line,
      anchor: anchorFor(lines, route.line),
      ...(spec.note ? { note: spec.note } : {}),
    });
  }
  return out;
}

// Every route the post-auth hand-written dispatchers can answer, sorted by handler then path so the
// checked-in matrix diff is stable. `sources` maps each dispatcher's repo-relative `file` to its
// source text — and, for an A4 split entry, each linked part under its own repo-relative path; a
// missing dispatcher source is a refusal, never an empty surface.
function enumerateManualRoutes(sources) {
  const routes = [];
  for (const spec of MANUAL_DISPATCHERS) {
    routes.push(...dispatcherRoutes(spec, sources));
  }
  routes.sort((a, b) => (a.handler + `\u0000${a.method} ${a.kind} ${a.path}`)
    .localeCompare(b.handler + `\u0000${b.method} ${b.kind} ${b.path}`));
  return routes;
}

module.exports = {
  MANUAL_DISPATCHERS,
  a4LinkedPartFiles,
  enumerateManualRoutes,
};
