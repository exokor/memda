'use strict';
const S = require('../state');
const assert = require('node:assert');



// ---- Durable title on the seeded placeholder cards ----
// One fixture, one name on every surface. The startup-task seed path used to title its placeholder
// from `startup_tasks.label` — the create-time echo — while the desktop sidebar (and the phone's
// session detail) read `ctm_sessions.title`. For a session the user renamed, or for one whose
// name the agent wrote, the two disagreed: the phone's home list and the desktop
// Overview showed the echo, the sidebar showed the name.
//
// Render reads covered here (one fixture, both DB-only placeholder reads):
//   * phone home list / desktop Overview: buildSessionStandupSnapshot (its `card.title` is
//     cardTitleText(session.label) — lib/session-standup.js:736), fed by the seeded placeholder;
//   * the placeholder object the seed loop itself pushes (startupTaskPlaceholderSession).
// NOT covered here (a different builder, already durable-title-correct):
// lib/recent-session-catalog-response.js's `_recentSessionFromDbRow` / lib/all-sessions-query.js's
// `resolveTitleView`-derived title, which is what /api/recent-sessions (the desktop sidebar and the
// phone session detail) serves: it reads ctm_sessions.title directly, so it never had the divergence.
S.describe('durable title on the seeded placeholder cards', () => {
  const ECHO_LABEL = 'Shell: /repo/widget';
  const DURABLE_TITLE = 'Fix the widget regression';
  const row = () => ({
    session_id: 'standup-a', ctm_session_id: 'standup-a', label: ECHO_LABEL,
    cmd: 'claude', cwd: '/repo/widget', type: 'pty', created_at: '2026-04-30T11:00:00.000Z',
  });

  S.it('startup_tasks.label != ctm_sessions.title: the placeholder carries the durable title', () => {
    const placeholder = S.startupTaskPlaceholderSession(row(), { title: DURABLE_TITLE, userRenamed: false });
    assert.equal(placeholder.label, DURABLE_TITLE, 'the durable title wins over the echoed label');
    const card = S.buildSessionStandupSnapshot({ sessions: [placeholder], now: S.NOW })
      .sessions.find((item) => item.id === 'standup-a');
    assert.equal(card.title, DURABLE_TITLE, 'the phone list / Overview card shows the same name');
  });

  S.it('falls back to the row label only when no ctm_sessions row exists', () => {
    assert.equal(S.startupTaskPlaceholderSession(row(), null).label, ECHO_LABEL);
    assert.equal(S.startupTaskPlaceholderSession(row()).label, ECHO_LABEL, 'and for a caller with no reader');
    assert.equal(S.startupTaskPlaceholderSession(row(), { userRenamed: false }).label, ECHO_LABEL, 'a titleless row is a miss');
  });

  S.it('reads titles in ONE batch per list build, never per row', () => {
    const calls = [];
    const tasks = [row(), { ...row(), session_id: 'standup-b', ctm_session_id: 'standup-b' }];
    const placeholders = S.selectUnmatchedStartupTaskPlaceholders([], tasks, (ids) => {
      calls.push(ids);
      return new Map([['standup-a', { title: DURABLE_TITLE }], ['standup-b', { title: 'Second name' }]]);
    });
    assert.deepEqual(calls, [['standup-a', 'standup-b']], 'one reader call carrying every id in the build');
    assert.deepEqual(placeholders.map((p) => p.label), [DURABLE_TITLE, 'Second name']);
  });

  S.it('keeps a live session id out of the seed, so the live card is untouched', () => {
    const existing = [{ id: 'standup-a', label: 'live name' }];
    const placeholders = S.selectUnmatchedStartupTaskPlaceholders(existing, [row()],
      () => new Map([['standup-a', { title: DURABLE_TITLE }]]));
    assert.deepEqual(placeholders, []);
  });
});

// ---- Followup (physical source input ownership) ----------------------------------------------
// The original eight physical reads consume six product files. The inline fs call uses the
// entry's forwarded require.resolve; other readers use its lexical dirname. The added case
// supports this family's current immutable aliases and rejects ambiguous bindings.
require('node:test').test('input ownership: the entry declares exactly the product files its emitted readers read', () => {
  const assert = require('node:assert/strict');
  const acorn = require('acorn');
  const crypto = require('node:crypto');
  const fs = require('node:fs');
  const path = require('node:path');
  const digestLib = require('../../../../../tools/test-input-digest.js');
  const graphLib = require('../../../../../tools/test-impact-graph.js');
  const { frontendReadSites } = require('../../helpers/frontend-read-sites');
  const FRAGMENT = 'session-standup.test';
  const READER_RELS = ["session-standup.test.js", "session-standup.test/state.js", "session-standup.test/parts/01-authority-for.js", "session-standup.test/init/01.js", "session-standup.test/init/02.js", "session-standup.test/init/03.js", "session-standup.test/init/04.js"];
  const BINDING_OWNERS = {};
  const EXPECTED_READ_SITES = 8;
  // The LOGICAL entry directory: what `S.__dirname` stands for at runtime.
  const testsDir = S.__dirname;
  const repoRoot = require('@memda/shared/repo-root').resolveRepoRoot(testsDir); // the marker walk: `packages/` is not the root in the export
  const entryAbs = path.join(testsDir, `${FRAGMENT}.js`);
  const readSource = (relPath) => fs.readFileSync(path.join(testsDir, relPath), 'utf8');

  const walk = (node, visit, parent = null) => {
    if (!node || typeof node.type !== 'string') return;
    visit(node, parent);
    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
      const value = node[key];
      for (const child of Array.isArray(value) ? value : [value]) walk(child, visit, node);
    }
  };
  // `const fs = require('node:fs')` / `const fs = require('fs')`: the whole builtin object, never a
  // destructured lookalike. `path` is matched the same way.
  const moduleAlias = (node, spec) => (node.type === 'VariableDeclarator' && node.id.type === 'Identifier'
    && node.init && node.init.type === 'CallExpression' && node.init.callee.type === 'Identifier'
    && node.init.callee.name === 'require' && node.init.arguments.length === 1
    && node.init.arguments[0].type === 'Literal' && node.init.arguments[0].value === spec
    ? node.id.name : null);

  const asts = new Map();
  const parents = new WeakMap();
  const nodeOwners = new WeakMap();
  for (const relPath of READER_RELS) {
    const ast = acorn.parse(readSource(relPath).split('// ---- Followup (physical source input ownership)')[0],
      { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true });
    walk(ast, (node, parent) => { parents.set(node, parent); nodeOwners.set(node, ast); });
    asts.set(relPath, ast);
  }

  // The bounded execution corpus is the actual loader's resolved dependency set.
  const entryRelPath = `packages/ctm/tests/${FRAGMENT}.js`;
  const loader = graphLib.parseFile(entryRelPath, readSource(`${FRAGMENT}.js`));
  assert.equal(loader.scanError, null);
  const resolvedMembers = [...new Set(loader.edges.map((specifier) => graphLib.resolveSpecifier(
    entryAbs, specifier, repoRoot, graphLib.DEFAULT_ROOTS)).filter(Boolean)
    .map((absolute) => path.relative(repoRoot, absolute).split(path.sep).join('/')))].sort();
  assert.deepEqual(resolvedMembers, READER_RELS.filter((rel) => rel !== `${FRAGMENT}.js`)
    .map((rel) => `packages/ctm/tests/${rel}`).sort(), 'the corpus matches the actual entry imports');
  assert.equal(path.resolve(__dirname, '..', '..'), testsDir, 'the forwarded base is the logical tests directory');
  const expectedState = path.join(testsDir, FRAGMENT, 'state.js');
  const dirnameWrites = [];
  const forwardedRequireWrites = [];
  for (const [relPath, ast] of asts) {
    if (relPath !== `${FRAGMENT}/state.js`) {
      const states = ast.body.flatMap((stmt) => stmt.type === 'VariableDeclaration' ? stmt.declarations : [])
        .filter((decl) => decl.id.type === 'Identifier' && decl.id.name === 'S');
      assert.equal(states.length, 1, `${relPath} has one Program state import`);
      const state = states[0].init;
      assert.ok(state && state.type === 'CallExpression' && state.callee.name === 'require'
        && state.arguments.length === 1 && typeof state.arguments[0].value === 'string');
      assert.equal(graphLib.resolveSpecifier(path.join(testsDir, relPath), state.arguments[0].value,
        repoRoot, graphLib.DEFAULT_ROOTS), expectedState, `${relPath} loads the same physical state`);
    }
    walk(ast, (node) => {
      const target = node.type === 'AssignmentExpression' ? node.left
        : node.type === 'UpdateExpression' || node.type === 'UnaryExpression' && node.operator === 'delete' ? node.argument : null;
      const chain = [];
      let base = target;
      while (base && base.type === 'MemberExpression') {
        chain.unshift(base.computed ? base.property.value : base.property.name);
        base = base.object;
      }
      if (base && base.type === 'Identifier' && base.name === 'S' && chain[0] === '__require') {
        assert.ok(chain.length === 1 && node.type === 'AssignmentExpression' && node.operator === '='
          && ast.body.some((statement) => statement.type === 'ExpressionStatement' && statement.expression === node),
        'the forwarded require and its resolve method cannot be overwritten');
        forwardedRequireWrites.push({ relPath, rhs: node.right.type === 'Identifier' ? node.right.name : null });
      }
      if (node.type === 'CallExpression') assert.ok(!node.arguments.some((argument) => argument.type === 'Identifier' && argument.name === 'S'),
        'the state object does not escape to an opaque mutator');
      if (node.type !== 'AssignmentExpression' || node.left.type !== 'MemberExpression'
        || node.left.object.type !== 'Identifier' || node.left.object.name !== 'S') return;
      if ((node.left.computed ? node.left.property.value : node.left.property.name) === '__dirname') {
        dirnameWrites.push({ relPath, operator: node.operator, rhs: node.right.type === 'Identifier' ? node.right.name : null });
      }
    });
  }
  assert.deepEqual(forwardedRequireWrites, [{ relPath: `${FRAGMENT}.js`, rhs: 'require' }],
    'only the entry captures its own lexical require');
  assert.deepEqual(dirnameWrites, [{ relPath: `${FRAGMENT}.js`, operator: '=', rhs: '__dirname' }],
    'only the loader assigns its lexical dirname; no nested writer changes the base');

  // --- Program-level `S.<name>` writes: exactly one `S.__dirname` capture, and in the logical entry ---
  const dirnameCaptures = [];
  const programBindings = new Map();
  const duplicateBindings = [];
  let fsAliasCount = 0;
  let pathAliasCount = 0;
  for (const [relPath, ast] of asts) {
    for (const statement of ast.body) {
      if (statement.type !== 'ExpressionStatement' || statement.expression.type !== 'AssignmentExpression') continue;
      const { left, right } = statement.expression;
      if (left.type !== 'MemberExpression' || left.computed) continue;
      if (left.object.type !== 'Identifier' || left.object.name !== 'S' || left.property.type !== 'Identifier') continue;
      if (left.property.name === '__dirname') {
        dirnameCaptures.push({ relPath, value: right.type === 'Identifier' ? right.name : '<non-identifier>' });
        continue;
      }
      if (right.type !== 'CallExpression' || right.callee.type !== 'MemberExpression' || right.callee.computed) continue;
      if (right.callee.property.name !== 'join' || right.callee.object.type !== 'Identifier') continue;
      if (programBindings.has(left.property.name)) { duplicateBindings.push(left.property.name); continue; }
      programBindings.set(left.property.name, { relPath, expr: right, operator: statement.expression.operator });
    }
    const fsAliases = new Set();
    const pathAliases = new Set();
    walk(ast, (node) => {
      const fsAlias = moduleAlias(node, 'node:fs') || moduleAlias(node, 'fs');
      if (fsAlias) fsAliases.add(fsAlias);
      const pathAlias = moduleAlias(node, 'node:path') || moduleAlias(node, 'path');
      if (pathAlias) pathAliases.add(pathAlias);
    });
    // This extractor supports only this family's unique immutable Program/suite aliases. Reject a
    // nested/hoisted shadow instead of treating an identically spelled name as a binding.
    const bindingNames = (pattern) => {
      if (!pattern) return [];
      if (pattern.type === 'Identifier') return [pattern.name];
      if (pattern.type === 'RestElement') return bindingNames(pattern.argument);
      if (pattern.type === 'AssignmentPattern') return bindingNames(pattern.left);
      if (pattern.type === 'ArrayPattern') return pattern.elements.flatMap(bindingNames);
      if (pattern.type === 'ObjectPattern') return pattern.properties.flatMap((property) =>
        bindingNames(property.type === 'RestElement' ? property.argument : property.value));
      return [];
    };
    const aliases = new Set(['S', ...fsAliases, ...pathAliases]);
    const definitions = new Map([...aliases].map((name) => [name, []]));
    walk(ast, (node) => {
      const names = node.type === 'VariableDeclarator' ? bindingNames(node.id)
        : /Function/.test(node.type) || node.type === 'ArrowFunctionExpression'
          ? [...bindingNames(node.id), ...node.params.flatMap(bindingNames)]
          : node.type === 'CatchClause' ? bindingNames(node.param)
            : /Class/.test(node.type) ? bindingNames(node.id) : [];
      for (const name of names) {
        assert.ok(name !== 'require' && name !== '__dirname', `${relPath} cannot shadow a lexical CJS anchor`);
        if (definitions.has(name)) definitions.get(name).push(node);
      }
      const target = node.type === 'AssignmentExpression' ? node.left
        : node.type === 'UpdateExpression' || node.type === 'UnaryExpression' && node.operator === 'delete'
          ? node.argument : null;
      if (target && target.type === 'Identifier') {
        assert.ok(!aliases.has(target.name) && target.name !== 'require' && target.name !== '__dirname', `${relPath} cannot rebind a reader alias`);
      }
      if (target && target.type === 'MemberExpression' && target.object.type === 'Identifier') {
        const property = target.computed ? target.property.value : target.property.name;
        if (fsAliases.has(target.object.name) || pathAliases.has(target.object.name)) {
          assert.ok(!target.computed || typeof property === 'string', `${relPath} cannot write an unknown builtin property`);
          assert.ok(!(fsAliases.has(target.object.name) && property === 'readFileSync')
            && !(pathAliases.has(target.object.name) && property === 'join'),
          `${relPath} cannot overwrite a builtin reader method`);
        }
        if (target.object.name === 'S' && (property === '__dirname' || Object.hasOwn(BINDING_OWNERS, property))) {
          assert.ok(node.type === 'AssignmentExpression' && node.operator === '='
            && ast.body.some((statement) => statement.type === 'ExpressionStatement' && statement.expression === node),
          `${relPath} changes a path anchor outside its Program assignment`);
        }
        if (target.object.name === 'S' && target.computed) {
          assert.ok(target.property.type === 'Literal' && typeof target.property.value === 'string',
            `${relPath} cannot write an unknown state property`);
        }
      }
    });
    const aliasScopes = new Map();
    for (const name of aliases) {
      if (relPath === `${FRAGMENT}/state.js` && name === 'S') continue;
      const declarations = definitions.get(name);
      assert.ok(declarations.length > 0, `${relPath} binds ${name}`);
      if (name === 'S') assert.equal(declarations.length, 1, `${relPath} has one unshadowed state import`);
      const owners = [];
      for (const binding of declarations) {
        const declaration = parents.get(binding);
        const scope = declaration && parents.get(declaration);
        assert.ok(binding.type === 'VariableDeclarator' && declaration && declaration.type === 'VariableDeclaration'
          && declaration.kind === 'const' && scope && ['Program', 'BlockStatement'].includes(scope.type)
          && scope.body.includes(declaration), `${relPath} binds ${name} as a const in its actual scope`);
        if (name === 'S') assert.equal(scope.type, 'Program');
        else assert.ok(moduleAlias(binding, fsAliases.has(name) ? 'node:fs' : 'node:path')
          || moduleAlias(binding, fsAliases.has(name) ? 'fs' : 'path'), `${relPath} binds the whole builtin, never a shadow value`);
        owners.push({ declaration, scope });
      }
      aliasScopes.set(name, owners);
    }
    fsAliasCount += fsAliases.size;
    pathAliasCount += pathAliases.size;
    ast.info = { fsAliases, pathAliases, aliasScopes };
  }
  assert.deepEqual(dirnameCaptures, [{ relPath: `${FRAGMENT}.js`, value: '__dirname' }],
    'the family has exactly one Program-level S.__dirname capture, in the logical entry');
  assert.deepEqual(duplicateBindings, [], 'no Program-level `S.<name> = path.join(...)` binding is written twice');
  assert.ok(fsAliasCount > 0 && pathAliasCount > 0, 'the audited family contains builtin reader imports');

  const assertAliasUse = (name, node) => {
    const owners = nodeOwners.get(node).info.aliasScopes.get(name) || [];
    let scope = node;
    while (scope) {
      const bindings = owners.filter((owner) => owner.scope === scope);
      if (bindings.length) {
        assert.equal(bindings.length, 1, `${name} has one nearest lexical binding`);
        assert.ok(bindings[0].declaration.end <= node.start, `${name} is initialized before this read site`);
        return;
      }
      scope = parents.get(scope);
    }
    assert.fail(`${name} is not visible at this actual reader`);
  };

  // --- the product inputs, derived from the emitted readers' own bindings (never their spellings) ---
  const bindingReadCounts = new Map();
  const joinSegments = (node, pathNames) => {
    if (!node || node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression' || node.callee.computed) return null;
    if (node.callee.property.name !== 'join' || node.callee.object.type !== 'Identifier') return null;
    if (!pathNames.has(node.callee.object.name)) return null;
    assertAliasUse(node.callee.object.name, node);
    const [base, ...rest] = node.arguments;
    let baseSegments;
    if (base && base.type === 'MemberExpression' && !base.computed && base.object.type === 'Identifier' && base.object.name === 'S'
      && base.property.type === 'Identifier') {
      if (base.property.name === '__dirname') {
        baseSegments = [];
      } else {
        const binding = programBindings.get(base.property.name);
        if (!binding) return null;
        bindingReadCounts.set(base.property.name, (bindingReadCounts.get(base.property.name) || 0) + 1);
        const inner = joinSegments(binding.expr, asts.get(binding.relPath).info.pathAliases);
        if (!inner) return null;
        baseSegments = inner.segments;
      }
    } else {
      return null; // a temp-dir / fixture read: not anchored at the logical entry, never a product input
    }
    const segments = [...baseSegments];
    const dynamicArgs = [];
    for (const argument of rest) {
      if (argument.type === 'Literal' && typeof argument.value === 'string') segments.push(argument.value);
      else if (argument.type === 'Identifier') dynamicArgs.push(argument.name);
      else dynamicArgs.push(null);
    }
    return { segments, dynamicArgs };
  };
  // An anchored read argument is either an inline `path.join(S.__dirname | S.<binding>, ...)` or a bare
  // `S.<binding>` naming one (`S.setupPath`). Both are resolved through the binding the reader really
  // declared -- never through an independent lookalike table of paths.
  const anchoredFrom = (node, pathNames) => {
    if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && !node.callee.computed
      && node.callee.property.name === 'resolve' && node.callee.object.type === 'MemberExpression'
      && !node.callee.object.computed && node.callee.object.property.name === '__require'
      && node.callee.object.object.type === 'Identifier' && node.callee.object.object.name === 'S') {
      assert.ok(node.arguments.length === 1 && node.arguments[0].type === 'Literal' && typeof node.arguments[0].value === 'string');
      const resolved = require('node:module').createRequire(entryAbs).resolve(node.arguments[0].value);
      return { segments: [path.relative(testsDir, resolved)], dynamicArgs: [] };
    }

    if (node.type === 'MemberExpression' && !node.computed && node.object.type === 'Identifier' && node.object.name === 'S'
      && node.property.type === 'Identifier') {
      const binding = programBindings.get(node.property.name);
      if (!binding) return null;
      bindingReadCounts.set(node.property.name, (bindingReadCounts.get(node.property.name) || 0) + 1);
      return joinSegments(binding.expr, asts.get(binding.relPath).info.pathAliases);
    }
    return joinSegments(node, pathNames);
  };

  const perFileDerived = new Map();
  const unresolvedDynamic = [];
  let readSites = 0;
  for (const [relPath, ast] of asts) {
    const { fsAliases, pathAliases } = ast.info;
    const inputs = new Set();
    const sourceRead = frontendReadSites(ast, { filename: path.join(testsDir, relPath), repoRoot });
    walk(ast, (node) => {
      const reader = sourceRead(node);
      if (reader) {
        const entry = reader.argument;
        let join;
        if (entry.type === 'Literal' && typeof entry.value === 'string') {
          assert.ok(!path.isAbsolute(entry.value), `${relPath} uses a literal root-relative reader path`);
          const root = reader.method === 'readLogicalSource' ? repoRoot : path.join(testsDir, '..', 'public');
          join = { segments: [path.relative(testsDir, path.resolve(root, entry.value)).split(path.sep).join('/')], dynamicArgs: [] };
        } else join = anchoredFrom(entry, pathAliases);
        assert.ok(join && join.dynamicArgs.length === 0, `${relPath} reads one concrete anchored product path`);
        readSites += 1;
        inputs.add(path.posix.join(...join.segments));
        return;
      }
      if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression' || node.callee.computed) return;
      if (node.callee.property.name !== 'readFileSync') return;
      const object = node.callee.object;
      const inlineFs = object.type === 'CallExpression' && object.callee.type === 'Identifier'
        && object.callee.name === 'require' && object.arguments.length === 1
        && object.arguments[0].type === 'Literal' && ['fs', 'node:fs'].includes(object.arguments[0].value);
      if (!inlineFs && (object.type !== 'Identifier' || !fsAliases.has(object.name))) return;
      if (!inlineFs) assertAliasUse(object.name, node);
      const join = anchoredFrom(node.arguments[0], pathAliases);
      if (!join) return;
      readSites += 1;
      if (join.dynamicArgs.length === 0) { inputs.add(path.posix.join(...join.segments)); return; }
      unresolvedDynamic.push(`${relPath}: ${join.segments.join('/')}`);
    });
    perFileDerived.set(relPath, [...inputs].sort());
  }
  const derived = [...new Set([...perFileDerived.values()].flat())].sort();

  assert.ok(derived.length > 0, 'the emitted readers must read product files through the logical entry directory');
  assert.deepEqual(unresolvedDynamic, [], 'every anchored product read must be a literal path');
  assert.equal(readSites, EXPECTED_READ_SITES, 'the family still reads its product files through exactly the recorded anchored sites');
  for (const input of derived) assert.ok(fs.existsSync(path.join(testsDir, input)), `${input} exists`);
  for (const [name, owner] of Object.entries(BINDING_OWNERS)) {
    const binding = programBindings.get(name);
    assert.ok(binding, `S.${name} must be a Program-level path.join(...) binding`);
    assert.equal(binding.relPath, owner, `S.${name} must be bound in ${owner}`);
    assert.equal(binding.operator, '=', `S.${name} uses an ordinary assignment`);
    assert.ok((bindingReadCounts.get(name) || 0) > 0, `S.${name} must feed at least one real readFileSync call`);
  }

  const declaredOf = (relPath) => digestLib.parseDeclaredInputs(path.join(testsDir, relPath))
    .map((abs) => path.relative(testsDir, abs)).sort();
  const entryDeclared = declaredOf(`${FRAGMENT}.js`);
  assert.deepEqual(entryDeclared, derived,
    `the logical entry must declare exactly the product files its readers read (missing: ${derived.filter((input) => !entryDeclared.includes(input)).join(' ') || 'none'}; extra: ${entryDeclared.filter((input) => !derived.includes(input)).join(' ') || 'none'})`);
  for (const relPath of READER_RELS) {
    const own = declaredOf(relPath);
    const ownDerived = perFileDerived.get(relPath) || [];
    for (const input of ownDerived) assert.ok(own.includes(input), `${relPath} must declare ${input}, which its own AST reads`);
    for (const input of own) assert.ok(derived.includes(input), `${relPath} declares ${input}, which no emitted reader reads`);
    if (ownDerived.length > 0) assert.deepEqual(own, ownDerived, `${relPath} must declare exactly the product files it reads`);
  }

  // --- bounded declaration sensitivity, separate from the full execution graph proof ---
  const entryRel = `packages/ctm/tests/${FRAGMENT}.js`;
  const toRepoRel = (testsRel) => path.posix.normalize(path.relative(repoRoot, path.resolve(testsDir, testsRel)));
  const controlRel = 'packages/ctm/api-prompts.js'; // tracked, and outside the real entry's closure
  const assetRels = derived.map(toRepoRel);
  const world = new Map();
  for (const name of READER_RELS) world.set(`packages/ctm/tests/${name}`, readSource(name));
  // A digest probe needs input identities, not another read of the product files: only the actual reader
  // bytes go in as text, the asset/control identities are synthetic.
  for (const relPath of [...assetRels, controlRel]) world.set(relPath, `synthetic-input:${relPath}`);
  const gitBlob = (text) => crypto.createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest('hex');
  const identities = (map) => new Map([...map].map(([relPath, text]) => [relPath, gitBlob(text)]));
  const FIXED_ASSET = crypto.createHash('sha256').update('declaration-only-assets').digest('hex');
  const memberSet = new Set([entryRelPath, ...resolvedMembers]);
  const digestOf = (map) => digestLib.digestForTest(entryRel, {
    graph: { edges: new Map([[entryRel, new Set(READER_RELS.map((name) => `packages/ctm/tests/${name}`))]]), readEdges: new Map() },
    rootDir: repoRoot,
    tier: 'unit',
    fileTimeoutMs: 60000,
    component: 'ctm',
    resourceClass: ['pure'],
    blobShaOf: identities(map),
    readText: (relPath) => {
      const text = map.get(relPath);
      if (text === undefined) throw new Error(`unexpected digest read: ${relPath}`);
      return text;
    },
    assetDigestFor: () => FIXED_ASSET, // held fixed within each world
  }).digest;
  const base = digestOf(world);
  assert.match(base, /^[0-9a-f]{64}$/, 'the bounded probe must produce a valid digest');
  for (const assetRel of assetRels) {
    const mutated = new Map(world);
    mutated.set(assetRel, `${world.get(assetRel)}\n// ownership mutation\n`);
    assert.notEqual(digestOf(mutated), base, `${assetRel} must move the logical entry's input digest`);
  }
  const controlMutated = new Map(world);
  controlMutated.set(controlRel, `${world.get(controlRel)}\n// control mutation\n`);
  assert.equal(digestOf(controlMutated), base, 'an unrelated tracked file must not move the digest');
  assert.ok([...identities(world).values()].every((sha) => /^[0-9a-f]{40}$/.test(sha)));
  assert.match(FIXED_ASSET, /^[0-9a-f]{64}$/);
  for (const assetRel of assetRels) {
    const deleted = new Map(world);
    deleted.delete(assetRel);
    assert.throws(() => digestOf(deleted), (error) => error.code === 'DECLARED_INPUT_NOT_FOUND',
      `${assetRel} cannot silently disappear`);
  }
  const stripped = new Map(world);
  for (const member of memberSet) stripped.set(member, stripped.get(member).split('\n')
    .filter((line) => !/^\s*\/\/\s*@test-inputs:/.test(line)).join('\n'));
  const strippedBase = digestOf(stripped);
  for (const assetRel of assetRels) {
    const changed = new Map(stripped);
    changed.set(assetRel, `${stripped.get(assetRel)}\n// stripped-world mutation\n`);
    assert.equal(digestOf(changed), strippedBase, 'without the declarations no target moves this bounded world');
  }
  // Selection uses the same canonical header expansion and actual loader members. These are
  // terminal READ edges only; real executable closure is checked by the separate full-graph proof.
  const targets = new Set(digestLib.declaredTestInputShas(repoRoot, memberSet, {
    blobShaOf: identities(world), readText: (relPath) => {
      assert.ok(world.has(relPath), `unexpected selection read ${relPath}`);
      return world.get(relPath);
    },
  }).map(([relPath]) => relPath));
  const selectedGraph = {
    edges: new Map([[entryRel, new Set(resolvedMembers)]]),
    reverse: new Map(resolvedMembers.map((member) => [member, new Set([entryRel])])),
    readEdges: new Map([[entryRel, targets]]),
    readReverse: new Map([...targets].map((target) => [target, new Set([entryRel])])),
    execEdges: new Map(), execReverse: new Map(), dynamicCounts: new Map(),
  };
  for (const target of assetRels) {
    const selected = graphLib.selectTests(selectedGraph, [target], { tests: [entryRel] });
    assert.ok(selected.selected.has(entryRel), `${target} selects its logical entry`);
    assert.deepEqual(selected.unmapped, []);
  }
  assert.equal(graphLib.selectTests(selectedGraph, [controlRel], { tests: [entryRel] }).selected.has(entryRel), false);
});

require('node:test').test('frontend ownership readers authenticate imports and reject mutable or shadowed aliases', () => {
  const assert = require('node:assert/strict');
  const acorn = require('acorn');
  const path = require('node:path');
  const { frontendReadSites } = require('../../helpers/frontend-read-sites');
  const repoRoot = require('@memda/shared/repo-root').resolveRepoRoot(__dirname);
  const scan = (source) => {
    const ast = acorn.parse(source, { ecmaVersion: 'latest' });
    const match = frontendReadSites(ast, { filename: __filename, repoRoot });
    const found = [];
    const visit = (node) => {
      if (!node || typeof node.type !== 'string') return;
      const reader = match(node);
      if (reader) found.push(reader);
      for (const value of Object.values(node)) {
        for (const child of Array.isArray(value) ? value : [value]) visit(child);
      }
    };
    visit(ast);
    return found;
  };
  const spec = JSON.stringify(path.relative(__dirname, require.resolve('../../../bin/frontend-source.js')));
  const imported = `require(${spec})`;
  const whole = `const frontend = ${imported};`;
  const [inline] = scan(`${imported}.captureFrontendProgram('js/a.js');`);
  assert.equal(inline.method, 'captureFrontendProgram');
  assert.equal(inline.argument, inline.node.arguments[0], 'retain the actual argument node for the audit resolver');
  assert.equal(scan(`${whole} frontend.captureFrontendProgram('js/a.js');`).length, 1);
  assert.equal(scan(`const {readFrontendSource: inspect} = ${imported}; inspect('js/a.js');`).length, 1);
  const sourceSlice = JSON.stringify(path.relative(__dirname, path.join(__dirname, '..', '..', 'helpers', 'source-slice.js')));
  const sliceImport = `const helpers = require(${sourceSlice});`;
  assert.equal(scan(`${sliceImport} const extract = helpers.extractFunctionSource; helpers.readLogicalSource('packages/ctm/server.js');`).length, 1,
    'copying an unrelated source-slice utility does not escape or replace the reader module');
  assert.throws(() => scan(`${sliceImport} const read = helpers.readLogicalSource;`),
    'the actual reader method still cannot escape through an untracked binding');
  assert.deepEqual(scan("require('node:fs').captureFrontendProgram('js/a.js');"), []);
  assert.deepEqual(scan("const frontend = require('node:fs'); frontend.readFrontendSource('js/a.js');"), []);
  assert.throws(() => scan(`${whole} function run(frontend) { frontend.captureFrontendProgram('js/a.js'); }`));
  assert.throws(() => scan(`${whole} { const frontend = {}; frontend.captureFrontendProgram('js/a.js'); }`));
  assert.throws(() => scan(`let frontend = ${imported}; frontend.captureFrontendProgram('js/a.js');`));
  assert.throws(() => scan(`${whole} frontend = {}; frontend.captureFrontendProgram('js/a.js');`));
  assert.throws(() => scan(`${whole} frontend.captureFrontendProgram = fake;`));
  assert.throws(() => scan(`${whole} mutate(frontend); frontend.captureFrontendProgram('js/a.js');`));
  assert.throws(() => scan(`function run(require) { ${imported}.captureFrontendProgram('js/a.js'); }`));
});

// ---- The standup card says "Waiting on you" ----
// A session that asked its owner a question and kept working used to read "Work is still running; no
// operator action is needed yet." The
// overlay lives in lib/owner-question-standup.js (lib/session-standup.js is size- and function-frozen,
// so the rule may not grow the classifier) and is applied to the BUILT snapshot: while a session has
// open questions the card's goal becomes `Waiting on you: <oldest question, ≤ 120 chars>` and its
// recommendation says what to do and how long it has waited. With none (or no reader wired) the card
// must be byte-identical to before — pinned literally below.
//
// Read site: lib/owner-question-standup.js#applyOwnerQuestionsToStandup, which
// server/parts/19-mark-server.js calls right after S.buildSessionStandupSnapshot. The reader is INJECTED
// (openOwnerQuestions) and answers oldest-first, so row 0 is the question the card names.
S.describe('the standup card says "Waiting on you"', () => {
  const { applyOwnerQuestionsToStandup } = require('../../../lib/owner-question-standup');
  const QUESTION = 'Should I merge example-branch-a and example-branch-b to main?';
  const ASKED_MS = S.NOW - (2 * 60 * 60 * 1000);
  const session = () => ({ id: 'standup-b', label: 'fixture', lastActivity: S.NOW - (12 * 60 * 60 * 1000) });
  const reader = (rows) => () => rows;
  const rows = (question = QUESTION, askedAtMs = ASKED_MS) => [{ id: 'oq_b', question, asked_at_ms: askedAtMs }];
  // The real builder, then the overlay — exactly the production order. `undefined` skips the overlay.
  const card = (dep, now = S.NOW) => {
    const snapshot = S.buildSessionStandupSnapshot({ sessions: [session()], now: S.NOW });
    if (dep !== undefined) applyOwnerQuestionsToStandup(snapshot, dep, now);
    return snapshot.sessions.find((item) => item.id === 'standup-b');
  };

  S.it('one open question: the goal and the recommendation name it, with its age', () => {
    const c = card(reader(rows()));
    assert.equal(c.goal, `Waiting on you: ${QUESTION}`);
    assert.equal(c.recommendation, 'Answer the open question in the session (asked 2h 0m ago).');
  });

  S.it('the OLDEST row is the one the card names (the reader is oldest-first)', () => {
    const c = card(reader([
      ...rows('the oldest question', S.NOW - (24 * 60 * 60 * 1000)),
      ...rows('a newer question', S.NOW - 60_000),
    ]));
    assert.equal(c.goal, 'Waiting on you: the oldest question');
  });

  S.it('no open question, no reader, or an empty list: the card is unchanged (literal pin)', () => {
    const bare = card(undefined);
    assert.equal(bare.goal, 'fixture');
    assert.equal(bare.goalSource, 'title-fallback');
    assert.equal(bare.recommendation, 'Session is quiet; resume it only if this preserved context is still useful.');
    for (const dep of [undefined, null, reader([])]) {
      const c = card(dep);
      assert.equal(c.goal, bare.goal, 'goal is untouched');
      assert.equal(c.recommendation, bare.recommendation, 'recommendation is untouched');
      assert.equal(c.goalSource, bare.goalSource);
      assert.deepEqual(Object.keys(c).sort(), Object.keys(bare).sort(), 'no card key is added or removed');
    }
  });

  S.it('a throwing reader fails open to the unchanged card, with a REPORT log', () => {
    const logged = [];
    const original = console.error;
    console.error = (...args) => logged.push(args.join(' '));
    try {
      const c = card(() => { throw new Error('store down'); });
      assert.equal(c.goal, 'fixture');
      assert.equal(c.recommendation, 'Session is quiet; resume it only if this preserved context is still useful.');
      assert.ok(logged.some((line) => line.includes('open owner questions read failed')), `expected a REPORT line, saw ${JSON.stringify(logged)}`);
    } finally {
      console.error = original;
    }
  });

  S.it('CTM_OWNER_QUESTIONS=0 gates the surface off (the store\'s own flag)', () => {
    const previous = process.env.CTM_OWNER_QUESTIONS;
    process.env.CTM_OWNER_QUESTIONS = '0';
    try {
      const c = card(reader(rows()));
      assert.equal(c.goal, 'fixture');
      assert.doesNotMatch(c.recommendation, /open question/);
    } finally {
      if (previous === undefined) delete process.env.CTM_OWNER_QUESTIONS;
      else process.env.CTM_OWNER_QUESTIONS = previous;
    }
  });

  S.it('the overlay rewrites the snapshot\'s shared cards, so the lanes carry it too', () => {
    const snapshot = S.buildSessionStandupSnapshot({ sessions: [session()], now: S.NOW });
    applyOwnerQuestionsToStandup(snapshot, reader(rows()), S.NOW);
    const lane = snapshot.lanes.flatMap((l) => l.sessions).find((item) => item.id === 'standup-b');
    assert.equal(snapshot.sessions[0].goal, `Waiting on you: ${QUESTION}`);
    assert.equal(lane.goal, snapshot.sessions[0].goal, 'the lane entry is the same card object');
    assert.equal(lane.recommendation, 'Answer the open question in the session (asked 2h 0m ago).');
  });

  S.it('a long question is clipped (the module appends an ellipsis)', () => {
    const c = card(reader(rows('Q'.repeat(400), S.NOW)));
    assert.ok(c.goal.startsWith('Waiting on you: Q'), c.goal);
    assert.ok(c.goal.length <= 122, `clipped to the 120-char limit: ${c.goal.length}`);
    assert.ok(c.goal.endsWith('...'), c.goal);
    assert.equal(c.recommendation, 'Answer the open question in the session (asked 0m ago).');
  });
});
