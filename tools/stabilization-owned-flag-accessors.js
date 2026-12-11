'use strict';

// Only the flag channel uses this maintained CJS owner view. Numbered SQL/timer surfaces
// continue to come from each physical file. A state-field spelling is never authority:
// resolveOwners authenticates the complete family; actual module scopes and a unique canonical
// initializer authenticate the field. No generated source is rewritten or concatenated here.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { resolveOwners } = require('./flag-lint-owners');
const { planPathFor } = require('./logical-source');

module.exports = function collectOwned(root, api) {
  const { parseSource, analyzeScopes, childNodes, resolvingScope, unambiguous,
    lexicalCanonicalModule, physicallyCanonicalModule, canonicalAccessorModules,
    ACCESSOR_METHODS, analyzer, AccessorScanError } = api;
  const { isRepositorySourcePath } = require('./stabilization-lint');
  const fail = message => { throw new AccessorScanError(`owned accessor: ${message}`); };
  const canonical = new Set(canonicalAccessorModules(root)), physical = new Map();
  const methods = new Set(ACCESSOR_METHODS), all = [], snapshots = new Map();
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  function read(rel) {
    const file = path.join(root, rel), stat = fs.lstatSync(file);
    if (!stat.isFile() || fs.realpathSync(file) !== file) fail(`linked/non-file member ${rel}`);
    const bytes = fs.readFileSync(file);
    const seal = `${stat.mode}:${hash(bytes)}`;
    if (snapshots.has(rel) && snapshots.get(rel) !== seal) fail(`changed input ${rel}`);
    snapshots.set(rel, seal);
    return bytes.toString('utf8');
  }
  const planDirectory = path.join(root, 'lint/split-plans');
  let plans = [];
  try { plans = fs.readdirSync(planDirectory, { withFileTypes: true }); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const declarations = plans.filter(item => item.name.endsWith('.json')).map(item => {
    const rel = `lint/split-plans/${item.name}`;
    return { rel, plan: JSON.parse(read(rel)) };
  });
  // This adapter proves CJS state forwarding only. Other kinds retain physical discovery;
  // do not accidentally route browser/classic metadata through the CJS owner model.
  // Selection is by declared source kind, never flag names or expected registry keys.
  const otherKinds = new Set(declarations.filter(({ plan }) => plan.kind !== 'cjs').map(({ plan }) => plan.entry));
  const resolve = () => resolveOwners({ projectRoot: root,
    isSelected: rel => isRepositorySourcePath(rel) && !otherKinds.has(rel),
    isExcluded: rel => !isRepositorySourcePath(rel), scanText: () => [] });
  const owners = resolve();
  // A vanished manifest must not turn a CJS owner back into an ordinary physical scan.
  // The resolver authenticates manifest -> plan; this checks the reverse declaration edge.
  for (const { rel, plan } of declarations) {
    if (plan.kind !== 'cjs' || typeof plan.entry !== 'string' || !isRepositorySourcePath(plan.entry)) continue;
    if (planPathFor(plan.entry) !== rel || !owners.has(plan.entry)) fail(`missing/ambiguous manifest for ${rel}`);
  }
  function walk(ast, scopeFor, callback) {
    (function visit(node, scope) {
      const here = scopeFor.get(node) || scope;
      callback(node, here);
      for (const child of childNodes(node)) visit(child, here);
    })(ast, null);
  }
  function staticField(node) {
    return node?.type === 'MemberExpression' && !node.computed && !node.optional
      && node.property.type === 'Identifier' ? node.property.name : null;
  }
  function literalRequire(node, scope) {
    return node?.type === 'CallExpression' && !node.optional && node.callee.type === 'Identifier'
      && node.callee.name === 'require' && !resolvingScope(scope, 'require')
      && node.arguments.length === 1 && node.arguments[0].type === 'Literal'
      && typeof node.arguments[0].value === 'string' ? node.arguments[0].value : null;
  }
  function relativeTarget(spec, from) {
    if (typeof spec !== 'string' || !/^\.\.?\//.test(spec)) return null;
    const rel = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec));
    return rel.endsWith('.js') ? rel : `${rel}.js`;
  }
  function canonicalModule(node, scope, rel) {
    const spec = literalRequire(node, scope);
    const module = spec && lexicalCanonicalModule(spec, rel, canonical);
    if (!module) return null;
    if (!physicallyCanonicalModule(root, module, physical)) fail(`unproven canonical module ${module}`);
    read(module);
    return module;
  }
  // A const temporary generated for an original destructure is accepted by its ACTUAL lexical
  // declaration, not its name (__split_t is merely one emitter spelling).
  function temporaryModule(node, scope, row) {
    if (node?.type !== 'Identifier') return null;
    const home = resolvingScope(scope, node.name);
    if (!unambiguous(home, node.name)) return null;
    const binding = home.names.get(node.name)[0];
    return binding.init && row.constInitializers.has(`${binding.init.start}:${binding.init.end}`)
      ? canonicalModule(binding.init, binding.lexical, row.rel) : null;
  }
  function ownedScopes(ast) {
    // analyzeScopes already handles block-local class declarations but not the self-binding
    // of a named class expression. Represent ONLY that lexical scope as an equivalent block
    // plus class declaration for its public declaration pass. Executable/source AST and all
    // offsets remain original. Scope resolution itself is still the single public graph API.
    const originals = new Map();
    function project(node) {
      const copy = {};
      for (const [key, value] of Object.entries(node)) {
        copy[key] = Array.isArray(value) ? value.map(v => v?.type ? project(v) : v)
          : value?.type ? project(value) : value;
      }
      if (node.type === 'ClassExpression' && node.id) {
        copy.type = 'ClassDeclaration';
        const block = { type: 'BlockStatement', body: [copy] };
        originals.set(block, node); return block;
      }
      originals.set(copy, node); return copy;
    }
    const result = analyzeScopes(project(ast)), scopeFor = new Map();
    for (const [node, scope] of result.scopeFor) {
      if (originals.has(node)) scopeFor.set(originals.get(node), scope);
    }
    return { program: result.program, scopeFor };
  }
  for (const owner of owners.values()) {
    const plan = JSON.parse(read(owner.planPath)), manifest = JSON.parse(read(owner.manifestPath));
    if (plan.kind !== 'cjs') continue; // other supported kinds keep their physical flag channel
    const modules = owner.members.map(rel => {
      const source = read(rel), ast = parseSource(source, rel), scopes = ownedScopes(ast);
      const eagerAssignments = new Set();
      (function eager(node) {
        if (node.type === 'Program' || node.type === 'BlockStatement') node.body.forEach(eager);
        else if (node.type === 'ExpressionStatement' && node.expression.type === 'AssignmentExpression') {
          eagerAssignments.add(node.expression);
        }
      })(ast);
      return { rel, source, ast, ...scopes, aliases: new Set(), initializers: new Set(),
        constInitializers: new Set(), eagerAssignments };
    });
    const state = modules.find(row => row.rel === manifest.state);
    // The canonical state file has no authored effects or getters. A maintained field belongs in
    // a part/init module; allowing effects in this scaffold would create unauthenticated authority.
    const body = state?.ast.body;
    const assignment = body?.[1]?.expression, create = assignment?.right;
    if (!body || body.length !== 2 || body[0].directive !== 'use strict'
      || assignment?.type !== 'AssignmentExpression' || assignment.operator !== '='
      || staticField(assignment.left) !== 'exports' || assignment.left.object.name !== 'module'
      || create?.type !== 'CallExpression' || staticField(create.callee) !== 'create'
      || create.callee.object.name !== 'Object' || create.arguments.length !== 1
      || create.arguments[0].type !== 'Literal' || create.arguments[0].value !== null) {
      fail(`noncanonical state scaffold ${manifest.state}`);
    }
    const fields = new Map(), safety = { unsafe: null }, identities = new Map();
    for (const row of modules) {
      walk(row.ast, row.scopeFor, (node, scope) => {
        if (node.type !== 'VariableDeclaration' || node.kind !== 'const') return;
        for (const decl of node.declarations) {
          if (decl.init) row.constInitializers.add(`${decl.init.start}:${decl.init.end}`);
          if (scope !== row.program || decl.id.type !== 'Identifier'
            || !unambiguous(scope, decl.id.name)) continue;
          const spec = literalRequire(decl.init, scope);
          if (relativeTarget(spec, row.rel) === manifest.state) row.aliases.add(decl.id.name);
        }
      });
      if (row.rel !== manifest.state && !row.aliases.size) fail(`missing canonical state binding ${row.rel}`);
    }
    const stateField = (row, node, scope) => staticField(node)
      && node.object.type === 'Identifier' && row.aliases.has(node.object.name)
      && resolvingScope(scope, node.object.name) === row.program
      ? node.property.name : null;
    function add(row, field, binding, node) {
      if (!field || !binding) return;
      if (!row.eagerAssignments.has(node)) fail(`conditional/deferred state initializer ${owner.entry}:${field}`);
      if (fields.has(field)) fail(`duplicate canonical state initializer ${owner.entry}:${field}`);
      fields.set(field, binding); row.initializers.add(node);
    }
    for (const row of modules) {
      walk(row.ast, row.scopeFor, (node, scope) => {
        if (node.type !== 'AssignmentExpression' || node.operator !== '=') return;
        const module = canonicalModule(node.right, scope, row.rel);
        if (module) {
          const field = stateField(row, node.left, scope);
          if (field) add(row, field, { kind: 'holder', module }, node);
          else if (node.left.type === 'ObjectPattern') {
            const bindings = node.left.properties.map(p => p.type === 'Property' && !p.computed
              && methods.has(p.key.name) && stateField(row, p.value, scope)
              ? [p.value.property.name, { kind: 'method', module, method: p.key.name }] : null);
            if (bindings.every(Boolean)) for (const [name, value] of bindings) add(row, name, value, node);
          }
        }
        const method = staticField(node.right), field = stateField(row, node.left, scope);
        const forwardedModule = methods.has(method)
          ? temporaryModule(node.right.object, scope, row) : null;
        if (field && forwardedModule) add(row, field,
          { kind: 'method', module: forwardedModule, method }, node);
      });
    }
    if (!fields.size) continue;
    const pending = [];
    for (const row of modules) {
      const resolveCanonicalModule = spec => {
        const module = lexicalCanonicalModule(spec, row.rel, canonical);
        if (!module) return null;
        if (!physicallyCanonicalModule(root, module, physical)) fail(`unproven canonical module ${module}`);
        read(module);
        return module;
      };
      const owned = { aliases: row.aliases, program: row.program, fields,
        initializers: row.initializers, safety };
      for (const event of analyzer({ resolveCanonicalModule, scopeFor: row.scopeFor,
        owned, sharedIdentities: identities }).run(row.ast)) {
        pending.push({ ...event, source: row.rel, owner: owner.entry,
          line: row.source.slice(0, event.start).split('\n').length });
      }
    }
    if (safety.unsafe || [...identities.values()].some(identity => identity.mutated)) {
      fail(`unproven state/accessor identity ${owner.entry}: ${safety.unsafe || 'mutated or escaped canonical accessor'}`);
    }
    all.push(...pending);
  }
  // Recheck the complete authenticated ownership model, then each byte/mode actually scanned.
  // A changed family is a refusal, never a smaller clean inventory or stale positive proof.
  const after = resolve();
  if (JSON.stringify([...owners].map(([key, row]) => [key, row.members]))
    !== JSON.stringify([...after].map(([key, row]) => [key, row.members]))) fail('owner set changed during scan');
  for (const rel of snapshots.keys()) read(rel);
  return all.sort((a, b) => a.source.localeCompare(b.source) || a.start - b.start);
};
