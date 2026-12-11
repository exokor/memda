'use strict';
// @test-inputs: ../../../public/m/more.js
const S = require('../state');
const assert = require('node:assert/strict');
const vm = require('node:vm');



S.test('phone More browse cannot publish a retired lease failure into the replacement view', async () => {
  const { webcrypto } = require('node:crypto');
  const { createPrivateStateScope } = require('../../../public/js/private-state-scope');
  const { createMobilePrivateStateRuntime } = require('../../../public/m/private-state-runtime');
  const { createMobilePrivateApi } = require('../../../public/m/private-api');
  const { extractFunctionSource } = require('../../helpers/source-slice');
  const moreSource = S.read('public/m/more.js');
  const origin = 'https://more-lifetime.test';
  let auth = { authenticated: true, source: 'device-token', isLoopback: false, deviceId: 'more-device-A' };
  let lease = null;
  let failCurrentBrowse = false;
  let releaseProjects;
  let signalProjects;
  const projectsStarted = new Promise((resolve) => { signalProjects = resolve; });
  const projectsHeld = new Promise((resolve) => { releaseProjects = resolve; });
  const rawFetch = async (input) => {
    const url = new URL(input, origin);
    if (url.pathname === '/api/reviews/tracked-projects') {
      if (failCurrentBrowse) return new Response(JSON.stringify({ message: '<denied>' }), { status: 503 });
      const response = new Response('{}', { status: 200 });
      response.json = () => { signalProjects(); return projectsHeld; };
      return response;
    }
    const body = url.pathname === '/api/auth/identity'
      ? { ok: true, auth, manifest: { ok: true, instanceId: 'more-instance', identity: { instanceId: 'more-instance' } } }
      : { auth };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  const win = {
    location: { origin }, crypto: webcrypto,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  };
  const runtime = createMobilePrivateStateRuntime({
    window: win,
    principalAccess: { getRawFetch: () => rawFetch },
    scopeFactory: createPrivateStateScope,
  });
  const isCurrent = (candidate) => candidate === lease && runtime.isCurrent(candidate);
  const privateScopeChangedError = () => Object.assign(new Error('Private phone data changed'), { code: 'private_scope_changed' });
  const privateApi = createMobilePrivateApi({
    window: win,
    getFetch: () => rawFetch,
    getRawPrincipalFetch: () => rawFetch,
    getLease: () => lease,
    getRuntime: () => runtime,
    isReady: () => !!lease && runtime.isCurrent(lease),
    privateLeaseCurrent: isCurrent,
    invalidate: (candidate) => { if (candidate === lease) runtime.invalidate(); },
    privateScopeChangedError,
    privateRequestControllers: new Set(),
    responseErrorMessage: (body, fallback) => body?.message || fallback,
    parseRetryAfterMs: () => 0,
    handleMobileAuthError() {},
  });

  const container = {
    _html: '',
    _child: null,
    set innerHTML(value) {
      this._html = value;
      this._child = { parentElement: this, markup: value, contains(node) { return node?.parentElement === this; } };
    },
    get innerHTML() { return this._html; },
    get firstElementChild() { return this._child; },
    querySelector(selector) {
      return selector === '#more-review-back-btn' && this._html.includes('more-review-back-btn')
        ? { parentElement: this._child, addEventListener(_type, listener) { this.listener = listener; } }
        : null;
    },
    contains(node) { return node?.parentElement === this._child; },
    querySelectorAll() { return []; },
  };
  const ctx = {
    $: (id) => id === 'more-content' ? container : container.querySelector(`#${id}`),
    api: (...args) => privateApi.request(...args),
    esc: (value) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    compactPath: String,
    openReview() {},
    renderMore() {},
    state: { activeTab: 'more' },
    capturePrivateLease: () => lease && runtime.isCurrent(lease) ? lease : null,
    isPrivateLeaseCurrent: isCurrent,
  };
  const browseSandbox = {};
  vm.createContext(browseSandbox);
  // openMoreReviewBrowse reads the module-level browse identity (token + lease) that
  // more.js declares at top level; carry those declarations into the sandbox verbatim.
  const browseModuleState = moreSource.match(/^let reviewBrowse\w+ = [^;\n]+;$/gm) || [];
  assert.ok(browseModuleState.length >= 2, 'more.js declares the review-browse module state');
  vm.runInContext(
    `${browseModuleState.join('\n')}\n${extractFunctionSource(moreSource, 'ctxValue').text}\n${extractFunctionSource(moreSource, 'openMoreReviewBrowse').text}\nthis.browse = openMoreReviewBrowse;`,
    browseSandbox,
  );

  try {
    lease = await runtime.prepare();
    const retiredLease = lease;
    const browsing = browseSandbox.browse(ctx, retiredLease);
    await projectsStarted;

    runtime.invalidate();
    auth = { ...auth, deviceId: 'more-device-B' };
    lease = await runtime.prepare();
    const currentB = lease;
    container.innerHTML = 'B current More UI';
    const currentBShell = container.firstElementChild;
    releaseProjects({ projects: [] });
    await browsing;

    assert.equal(runtime.isCurrent(retiredLease), false);
    assert.equal(runtime.isCurrent(currentB), true);
    assert.equal(container.firstElementChild, currentBShell, 'the retired browse must preserve B’s exact rendered node');
    assert.equal(container.innerHTML, 'B current More UI', 'the retired browse error must not replace B’s More UI');

    failCurrentBrowse = true;
    await browseSandbox.browse(ctx, currentB);
    assert.match(container.innerHTML, /Could not load review items: &lt;denied&gt;/,
      'a current browse failure keeps the existing escaped retry UI');
  } finally {
    runtime.invalidate();
  }
});
// ── Input ownership (split followup) ──────────────────────────────────────────────────────────
// The split moved the entry's product reads into init/01.js and init/03.js behind
// `S.read = (file) => fs.readFileSync(path.join(S.root, file), 'utf8')`. `S.root` is a load-time
// property of the state object and the reader is a local helper, so tools/test-impact-graph.js sees
// an unknown-base read at best and nothing at all at worst. Five inputs were absent from the digest;
// stream-view.js already had executable ownership but lacked its separate terminal-read edge. This contract derives the real target list from the ACTUAL emitted readers' AST (never a
// canned list), proves the logical entry + its physical readers declare exactly those files, and
// proves each one moves the logical entry's own input digest.
S.test('input ownership: the logical entry and its readers declare every S.read product file', () => {
  const acorn = require('acorn');
  const crypto = require('node:crypto');
  const fsMod = require('node:fs');
  const pathMod = require('node:path');
  const graphLib = require('../../../../../tools/test-impact-graph.js');
  const digestLib = require('../../../../../tools/test-input-digest.js');

  const testsDir = S.__dirname;                                   // the LOGICAL entry directory
  const repoRoot = require('@memda/shared/repo-root').resolveRepoRoot(testsDir);
  const fragment = 'client-error-handling.test';
  const entryRel = `packages/ctm/tests/${fragment}.js`;
  const readerRels = [`${fragment}.js`, `${fragment}/parts/01-create-queue.js`, `${fragment}/init/01.js`,
    `${fragment}/init/02.js`, `${fragment}/init/03.js`, `${fragment}/state.js`];
  const readerRepoRels = readerRels.map((rel) => `packages/ctm/tests/${rel}`);
  const sourceOf = new Map(readerRels.map((rel) => [rel, fsMod.readFileSync(pathMod.join(testsDir, rel), 'utf8')]));
  const toRepo = (baseDir, rel) => pathMod.posix.normalize(pathMod.relative(repoRoot, pathMod.resolve(baseDir, rel)));

  const visitAst = (node, visit) => {
    if (!node || typeof node.type !== 'string') return;
    visit(node);
    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
      const value = node[key];
      for (const child of Array.isArray(value) ? value : [value]) visitAst(child, visit);
    }
  };
  const moduleAlias = (node, spec) => (node.type === 'VariableDeclarator' && node.id.type === 'Identifier'
    && node.init && node.init.type === 'CallExpression' && node.init.callee.type === 'Identifier'
    && node.init.callee.name === 'require' && node.init.arguments[0] && node.init.arguments[0].value === spec
    ? node.id.name : null);
  const memberOf = (node, object, property) => node && node.type === 'MemberExpression' && !node.computed
    && node.object.type === 'Identifier' && node.object.name === object
    && node.property.type === 'Identifier' && node.property.name === property;
  const literalString = (node) => (node && node.type === 'Literal' && typeof node.value === 'string' ? node.value : null);

  // --- the reader helper `S.read = (file) => fs.readFileSync(path.join(<anchor>, file), 'utf8')` ---
  const readAnchors = new Set();
  const rootSegments = new Map();   // `S.root = path.join(<anchor>, ...)` -> { anchor, segments }
  for (const [rel, source] of sourceOf) {
    const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true });
    const fsAliases = new Set();
    const pathAliases = new Set();
    visitAst(ast, (node) => {
      for (const spec of ['node:fs', 'fs']) { const alias = moduleAlias(node, spec); if (alias) fsAliases.add(alias); }
      for (const spec of ['node:path', 'path']) { const alias = moduleAlias(node, spec); if (alias) pathAliases.add(alias); }
      // `S.read = (file) => fs.readFileSync(path.join(S.root, file), 'utf8')`
      if (node.type === 'AssignmentExpression' && memberOf(node.left, 'S', 'read')
        && node.right && node.right.type === 'ArrowFunctionExpression') {
        visitAst(node.right, (inner) => {
          if (inner.type !== 'CallExpression') return;
          if (inner.callee.type !== 'MemberExpression' || !fsAliases.has(inner.callee.object.name)) return;
          if (inner.callee.property.name !== 'readFileSync') return;
          const [join] = inner.arguments;
          if (!join || join.type !== 'CallExpression' || !pathAliases.has(join.callee.object.name)) return;
          const [anchor, ...rest] = join.arguments;
          if (!memberOf(anchor, 'S', 'root')) return;
          if (rest.length !== 1 || rest[0].type !== 'Identifier') return;
          readAnchors.add('S.root');
        });
      }
      // `S.root = path.join(S.__dirname, '..')`
      if (node.type === 'AssignmentExpression' && memberOf(node.left, 'S', 'root')
        && node.right && node.right.type === 'CallExpression' && pathAliases.has(node.right.callee.object.name)) {
        const [anchor, ...rest] = node.right.arguments;
        if (memberOf(anchor, 'S', '__dirname') && rest.every((argument) => typeof literalString(argument) === 'string')) {
          rootSegments.set(rel, rest.map((argument) => literalString(argument)));
        }
      }
    });
  }
  assert.strictEqual(readAnchors.size, 1, 'exactly one reader helper definition must exist');
  assert.strictEqual(rootSegments.size, 1, 'exactly one S.root definition must exist');
  const [segments] = rootSegments.values();
  const readerBaseDir = pathMod.resolve(testsDir, ...segments);     // what S.root means at load time

  // --- the actual S.read(...) call sites, and the reader's executable requires -------------------
  const readTargets = new Set();
  const readTargetsByReader = new Map();
  const requireTargets = new Set();
  const dynamicReads = [];
  for (const [rel, source] of sourceOf) {
    const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true });
    visitAst(ast, (node) => {
      if (node.type !== 'CallExpression') return;
      if (memberOf(node.callee, 'S', 'read')) {
        const literal = literalString(node.arguments[0]);
        if (literal === null) { dynamicReads.push(`${rel}: S.read(<dynamic>)`); return; }
        const target = toRepo(readerBaseDir, literal);
        readTargets.add(target);
        if (!readTargetsByReader.has(rel)) readTargetsByReader.set(rel, new Set());
        readTargetsByReader.get(rel).add(target);
        return;
      }
      if (node.callee.type === 'Identifier' && node.callee.name === 'require') {
        const literal = literalString(node.arguments[0]);
        if (literal === null || !literal.startsWith('.')) return;   // a package or builtin: not a tree input
        const resolved = pathMod.extname(literal) === '' ? `${literal}.js` : literal; // the reader's own CommonJS resolution
        requireTargets.add(toRepo(pathMod.dirname(pathMod.join(testsDir, rel)), resolved));
      }
    });
  }
  assert.deepStrictEqual(dynamicReads, [], 'every S.read target must be a literal path');
  assert.strictEqual(readTargets.size, 6, `the readers read exactly six product files (derived: ${[...readTargets].sort().join(' ')})`);

  // --- declarations: exact actual reads only, never a broad public wildcard ----------------------
  const declaredPatterns = [];
  const declaredPerReader = new Map();
  for (const rel of readerRels) {
    const globs = digestLib.parseDeclaredInputsFromText(pathMod.join(testsDir, rel), sourceOf.get(rel))
      .map((abs) => pathMod.posix.normalize(pathMod.relative(repoRoot, abs)));
    declaredPerReader.set(rel, globs);
    declaredPatterns.push(...globs);
  }
  for (const pattern of declaredPatterns) {
    assert.ok(!/[*?[\]]/.test(pattern), `${pattern} must be an exact read, never a public wildcard`);
  }
  assert.deepStrictEqual([...declaredPerReader.get(`${fragment}.js`)].sort(), [...readTargets].sort(),
    'the logical entry must declare every actual helper read');
  for (const [reader, targets] of readTargetsByReader) assert.deepStrictEqual([...declaredPerReader.get(reader)].sort(), [...targets].sort(),
    `${reader} must declare exactly its own helper reads`);
  const declaringReaders = readerRels.filter((rel) => declaredPerReader.get(rel).length > 0);
  assert.ok(declaringReaders.includes(`${fragment}/init/01.js`), 'the reader that owns five of the reads must declare them');
  assert.ok(declaringReaders.includes(`${fragment}/init/03.js`), 'the reader that owns the More browse read must declare it');
  for (const target of readTargets) {
    assert.ok(declaredPatterns.includes(target), `${target} must be declared by the logical entry or its physical reader`);
  }
  assert.deepStrictEqual([...new Set(declaredPatterns)].sort(), [...readTargets].sort(),
    'the declarations must be exactly the product files the readers read — nothing more, nothing less');

  // --- one file is both an executable dependency and a terminal read -----------------------------
  const streamViewRel = 'packages/ctm/public/js/stream-view.js';
  assert.ok(requireTargets.has(streamViewRel), 'stream-view.js must be an executable dependency of the readers');
  assert.ok(readTargets.has(streamViewRel), 'stream-view.js must also be a terminal read, in its own category');

  // --- result-cache + selection probe on a bounded in-memory graph -------------------------------
  const execTargets = [...requireTargets].sort();
  const targets = [...readTargets].sort();
  const controlRel = 'packages/ctm/api-prompts.js';
  // Repo-relative keys: every digest row and every declared-input parse addresses the tree that way.
  const world = new Map([...sourceOf].map(([rel, text]) => [`packages/ctm/tests/${rel}`, text]));
  for (const rel of [...targets, ...execTargets]) if (!world.has(rel)) world.set(rel, `synthetic-input:${rel}`);
  world.set(controlRel, `synthetic-input:${controlRel}`);
  const blobShaOf = (map) => new Map([...map].map(([rel, text]) => [rel, crypto.createHash('sha256').update(text).digest('hex')]));
  const digestOf = (map) => digestLib.digestForTest(entryRel, {
    graph: { edges: new Map([[entryRel, new Set(readerRepoRels)]]), readEdges: new Map() },
    rootDir: repoRoot,
    tier: 'unit',
    resourceClass: ['pure'],
    blobShaOf: blobShaOf(map),
    readText: (rel) => {
      const text = map.get(rel);
      if (text === undefined) throw new Error(`unexpected digest read: ${rel}`);
      return text;
    },
    assetDigestFor: () => 'fixed-asset-digest', // held fixed: only declared input shas may move the digest
  }).digest;
  const base = digestOf(world);
  assert.match(base, /^[0-9a-f]{64}$/, 'the bounded probe must produce a valid digest');
  for (const target of targets) {
    const mutated = new Map(world);
    mutated.set(target, `${world.get(target)}\n// ownership mutation\n`);
    assert.notStrictEqual(digestOf(mutated), base, `${target} must move the logical entry's input digest`);
  }
  const controlMutated = new Map(world);
  controlMutated.set(controlRel, `${world.get(controlRel)}\n// control mutation\n`);
  assert.strictEqual(digestOf(controlMutated), base, 'an unrelated tracked file must not move the digest');

  const declaredTargets = new Set(digestLib.declaredTestInputShas(repoRoot, new Set(readerRepoRels), {
    blobShaOf: blobShaOf(world), readText: (rel) => {
      if (!world.has(rel)) throw new Error(`unexpected declaration read: ${rel}`);
      return world.get(rel);
    },
  }).map(([rel]) => rel));
  const execGraph = {
    edges: new Map([[entryRel, new Set([...execTargets, ...readerRepoRels])]]),
    reverse: new Map([...execTargets, ...readerRepoRels].map((rel) => [rel, new Set([entryRel])])),
    readEdges: new Map([[entryRel, new Set(declaredTargets)]]),
    readReverse: new Map([...declaredTargets].map((rel) => [rel, new Set([entryRel])])),
    execEdges: new Map(),
    execReverse: new Map(),
    dynamicCounts: new Map(),
  };
  const closure = digestLib.closureFor(execGraph, entryRel);
  assert.ok(closure.has(streamViewRel), 'stream-view.js must be inside the logical entry executable closure');
  for (const target of targets) {
    const hit = graphLib.selectTests(execGraph, [target], { tests: [entryRel] });
    assert.ok(hit.selected.has(entryRel), `${target} must select the logical entry`);
    assert.deepStrictEqual(hit.unmapped, [], `${target} must be a known graph input`);
  }
  assert.equal(graphLib.selectTests(execGraph, [controlRel], { tests: [entryRel] }).selected.has(entryRel), false);
});
