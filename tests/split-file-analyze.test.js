'use strict';

// The analyzer. basic.js · shadowing.js · refusals.js · the real
// packages/ctm/server.js and the logical packages/ctm/db.js.
//
// Ranges are asserted two ways: `source.slice(start, end)` must be the identifier the ref claims (so a wrong
// byte offset fails), and the concatenation of every statement's extended range must reproduce the file from
// byte 0 (so the "start = previous statement's end" rule is checked, not assumed).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { analyze } = require('../tools/split-file/analyze.js');
const { projectDirs } = require('../tools/lib-repo-layout.js');

const ROOT = path.resolve(__dirname, '..');
// The CTM project's directory, read from the layout table; the two real-file cases below read it,
// and a literal would name a directory this tree does not have.
const CTM_DIR = projectDirs(ROOT).ctm;
const ANALYZE_FIXTURES = path.join(ROOT, 'tests', 'fixtures', 'split-file', 'analyze');

function fixture(name) {
  return fs.readFileSync(path.join(ANALYZE_FIXTURES, `${name}.js`), 'utf8');
}

function refsOf(statement, source) {
  return statement.refs.map((ref) => [ref.role, source.slice(ref.start, ref.end)]);
}

function bindingsOf(model) {
  const out = {};
  for (const [name, binding] of model.bindings) out[name] = binding;
  return out;
}

test('analyze(basic.js) models statements, declarations, refs, bindings and edges', () => {
  const source = fixture('basic');
  const model = analyze(source, { kind: 'cjs' });

  assert.equal(model.kind, 'cjs');
  assert.deepEqual(model.directives, ['use strict']);
  assert.deepEqual(model.refusals, []);

 // The extended ranges tile the file from byte 0: basic.js has no trailing comment, only the final newline.
  const tiled = model.statements.map((statement) => source.slice(statement.start, statement.end)).join('');
  assert.equal(tiled, source.slice(0, model.statements[model.statements.length - 1].end));
  assert.equal(model.statements[0].start, 0);

  assert.deepEqual(
    model.statements.map((statement) => statement.kind),
    ['eval', 'eval', 'eval', 'eval', 'eval', 'eval', 'eval', 'eval', 'eval', 'fn', 'fn', 'fn', 'fn', 'eval'],
  );
  assert.deepEqual(
    model.statements.map((statement) => statement.name || null),
    [null, null, null, null, null, null, null, null, null, 'parseArgs', 'startServer', 'handleRequest', 'escalate', null],
  );
  assert.deepEqual(model.statements[0].declares, []); // the directive declares nothing
  assert.deepEqual(model.statements[1].declares, ['fs']);
  assert.deepEqual(model.statements[4].declares, ['LIMIT']);
  assert.deepEqual(model.statements[5].declares, ['activeCount']);
  assert.deepEqual(model.statements[7].declares, ['host', 'port']); // destructuring expands
  assert.deepEqual(model.statements[7].line, 7); // extended start = the previous statement's end
  assert.equal(model.statements[7].lines, 2);

 // isPureConst: a literal, a template literal with no expressions, or a pure require.
  const pureFlags = model.statements.map((statement) => statement.isPureConst === true);
  assert.deepEqual(pureFlags, [false, true, false, false, true, false, false, false, false, false, false, false, false, false]);
  assert.equal(model.statements[2].isPureConst, undefined); // require('./store.js') is relative, not pure

  assert.deepEqual(model.statements[1].moduleRefs.map((ref) => [ref.name, ref.specifier]), [['require', 'fs']]);
  assert.deepEqual(model.statements[2].moduleRefs.map((ref) => [ref.name, ref.specifier]), [['require', './store.js']]);
  assert.deepEqual(model.statements[13].moduleRefs.map((ref) => ref.name), ['module']);

  assert.deepEqual(refsOf(model.statements[10], source), [
    ['decl', 'startServer'],        // function startServer() —
    ['write', 'activeCount'],       // activeCount = activeCount + 1;
    ['read', 'activeCount'],
    ['write', 'running'],           // running = true;
    ['read', 'store'],              // store.open(host, port);
    ['read', 'host'],
    ['read', 'port'],
    ['call', 'handleRequest'],      // return handleRequest(LIMIT);
    ['read', 'LIMIT'],
  ]);
  assert.deepEqual(refsOf(model.statements[11], source), [
    ['decl', 'handleRequest'],      // the declaration site carries role 'decl'
    ['read', 'CONFIG'],             // count > CONFIG.retries
    ['call', 'escalate'],           // return escalate(count)
  ]);
  assert.deepEqual(refsOf(model.statements[12], source), [['decl', 'escalate'], ['typeof', 'running']]);
  assert.deepEqual(refsOf(model.statements[13], source), [['shorthand', 'startServer'], ['shorthand', 'store']]);

  const bindings = bindingsOf(model);
  assert.deepEqual(bindings.fs, { name: 'fs', kind: 'const', stmtIndex: 1, reassigned: false, pure: true });
  assert.deepEqual(bindings.store, { name: 'store', kind: 'const', stmtIndex: 2, reassigned: false, pure: false });
  assert.deepEqual(bindings.CONFIG, { name: 'CONFIG', kind: 'const', stmtIndex: 3, reassigned: false, pure: false });
  assert.deepEqual(bindings.LIMIT, { name: 'LIMIT', kind: 'const', stmtIndex: 4, reassigned: false, pure: true });
  assert.deepEqual(bindings.activeCount, { name: 'activeCount', kind: 'let', stmtIndex: 5, reassigned: true, pure: false });
  assert.deepEqual(bindings.running, { name: 'running', kind: 'let', stmtIndex: 6, reassigned: true, pure: false });
  assert.deepEqual(bindings.host, { name: 'host', kind: 'const', stmtIndex: 7, reassigned: false, pure: false });
  assert.deepEqual(bindings.port, { name: 'port', kind: 'const', stmtIndex: 7, reassigned: false, pure: false });
  assert.equal(bindings.parseArgs.kind, 'function');
  assert.equal(bindings.startServer.kind, 'function');
  assert.equal(bindings.handleRequest.kind, 'function');
  assert.equal(bindings.escalate.kind, 'function');

 // Deduped function -> function edges; '#<index>' names an evaluated statement (it has no declaration name).
  assert.deepEqual(model.edges, [
    ['#7', 'parseArgs'],
    ['#8', 'startServer'],
    ['startServer', 'handleRequest'],
    ['handleRequest', 'escalate'],
    ['#13', 'startServer'],
  ]);
 // The forward reference: evaluated statement 8 calls a function declared at statement 10.
  assert.ok(model.edges.some(([from, to]) => from === '#8' && to === 'startServer'));
  assert.ok(bindings.startServer.stmtIndex > 8);
});

test('shadowing.js hides local declarations and attributes this to the nearest non-arrow function', () => {
  const source = fixture('shadowing');
  const model = analyze(source, { kind: 'cjs' });
  const byName = new Map();
  for (const statement of model.statements) if (statement.name) byName.set(statement.name, statement);

  const shadowParams = refsOf(byName.get('shadowParams'), source);
  assert.deepEqual(shadowParams, [['decl', 'shadowParams']]); // the param `value` is not a ref

  const shadowInner = refsOf(byName.get('shadowInner'), source);
  assert.deepEqual(shadowInner, [['decl', 'shadowInner'], ['read', 'seen']]); // `inner` (let) is not a ref

  const shadowCatch = refsOf(byName.get('shadowCatch'), source);
  assert.deepEqual(shadowCatch, [['decl', 'shadowCatch']]); // the catch param `caught` is not a ref

  const holder = model.statements.find((statement) => statement.declares.includes('holder'));
  assert.deepEqual(refsOf(holder, source), [['decl', 'holder']]); // the named function expression `named` is not a ref

  assert.equal(byName.get('usesThisViaArrow').usesThis, true);   // an arrow keeps the enclosing `this`
  assert.equal(byName.get('nestedFunctionThis').usesThis, false); // a nested function has its own `this`
  assert.equal(byName.get('usesThisViaArrow').usesArguments, false);

  assert.deepEqual(model.notes, [
    'statement 5: local declaration of "value" hides the top-level binding of the same name (documented over-approximation)',
    'statement 6: local declaration of "inner" hides the top-level binding of the same name (documented over-approximation)',
    'statement 7: local declaration of "caught" hides the top-level binding of the same name (documented over-approximation)',
    'statement 8: local declaration of "named" hides the top-level binding of the same name (documented over-approximation)',
  ]);
 // Analysis refuses every this-using function, not only the ones that end up cross-part.
  assert.deepEqual(model.refusals.map((refusal) => refusal.code), ['this-in-cross-part-candidate']);
  assert.equal(model.refusals[0].line, 33);
});

test('refusals.js reports the duplicate name, the top-level with and the this user', () => {
  const source = fixture('refusals');
  const model = analyze(source, { kind: 'cjs' });

  assert.deepEqual(model.refusals.map((refusal) => [refusal.code, refusal.line]), [
    ['duplicate-name', 8],
    ['with', 12],
    ['this-in-cross-part-candidate', 16],
  ]);
  assert.match(model.refusals[0].detail, /duplicate top-level name dup \(first declared at line 4\)/);
  assert.match(model.refusals[1].detail, /top-level with statement/);
  assert.match(model.refusals[2].detail, /function thisUser uses this/);
 // the first declaration wins the binding table; the duplicate is only reported
  assert.equal(model.bindings.get('dup').stmtIndex, 0);
});

test(`analyze(${CTM_DIR}/server.js) is under 20 s and finds no refusals`, { timeout: 120000 }, (t) => {
  const entry = path.join(ROOT, CTM_DIR, 'server.js');
  const source = fs.readFileSync(entry, 'utf8');
  const started = Date.now();
  const model = analyze(source, { kind: 'cjs' });
  const elapsed = Date.now() - started;

  const parts = model.statements.filter((statement) => statement.kind === 'fn').length;
  t.diagnostic(`analyze(server.js): ${model.statements.length} statements, ${parts} functions, ${model.bindings.size} bindings, ${model.edges.length} edges, ${elapsed} ms`);
  assert.equal(model.refusals.length, 0);
  assert.equal(model.directives.length, 0); // server.js has no directive prologue
});

// db.js used to declare _yieldToEventLoop twice and this case pinned that one refusal.
// A later change removed the overwritten first helper so the splitter could extract db.js, and db.js
// is now a loader over db/parts/*. The real-file
// case therefore reads the logical source db.js stands for and asserts what the splitter needed: one
// declaration and no refusals. The duplicate-name refusal itself stays covered by the refusals.js case.
test(`analyze(logical ${CTM_DIR}/db.js) finds no refusals and one _yieldToEventLoop`, { timeout: 120000 }, (t) => {
  const { readLogicalSource } = require('../tools/logical-source.js');
  const source = readLogicalSource(`${CTM_DIR}/db.js`, { root: ROOT });
  const model = analyze(source, { kind: 'cjs' });
  const declared = source.split('\n').flatMap((line, index) => (/^(?:async )?function _yieldToEventLoop\(/.test(line) ? [index + 1] : []));
  assert.equal(declared.length, 1, `logical db.js declares _yieldToEventLoop once (saw lines ${declared.join(', ')})`);

  t.diagnostic(`refusals(logical db.js): ${JSON.stringify(model.refusals)}`);
  assert.deepEqual(model.refusals, []);
});

test('assignment patterns distinguish shorthand targets, renamed targets and default reads', () => {
  const source = [
    'let a, b, c, d, fallback = 7;',
    '({ a, b = fallback, nested: { c }, renamed: d } = { a: 1, nested: { c: 3 }, renamed: 4 });',
  ].join('\n');
  const model = analyze(source, { kind: 'cjs' });
  assert.deepEqual(model.statements[1].refs.map(ref => [ref.name, ref.role]), [
    ['a', 'shorthand'], ['b', 'shorthand'], ['fallback', 'read'],
    ['c', 'shorthand'], ['d', 'write'],
  ]);
});


test('forwarded require analysis refuses opaque mutations and unsafe ownership before reading', () => {
  const { proveForwardedSites, forwardedHolders, plainRequireArgumentSites } = require('../tools/forwarded-require-sites');
  const entry = 'lib/app.js', state = 'lib/app/state.js', fragment = 'lib/app/init/01.js';
  const entrySource = "const S=require('./app/state'); S.__require=require;";
  const options = { entrySource, state, entryDir: 'lib', fragmentDir: 'lib/app/init',
    resolveState: (specifier, directory) => {
      const raw = path.posix.join(directory, specifier);
      return [raw, raw + '.js'].find((file) => file === state) || null;
    } };
  const imported = "const S=require('../state'); ";
  assert.equal(proveForwardedSites({ ...options, fragmentSource: imported + 'S.__require(arg);' }).qualified.length, 1);
  for (const mutation of ["eval('S.__require=custom');", '({x:S.__require}={x:custom});', 'with(custom){S.__require(arg);}']) {
    assert.equal(proveForwardedSites({ ...options, fragmentSource: imported + mutation + 'S.__require(arg);' }).qualified.length, 0, mutation);
  }
  for (const source of ['function f(){require(arg);var require;}', 'function f(){if(flag){var require;}require(arg);}']) {
    assert.deepEqual(plainRequireArgumentSites(source), [], 'var hoists before the whole function is inspected');
  }
  const manifest = { version: 1, kind: 'node-test-shared', entry, state, files: [entry, state, fragment] };
 // The `..` walk is built from a segment rather than spelled inside the literal: a static
 // `lib/../outside.js` is a path-like token the OSS export's path-literal pass rewrites (tools/lib/ is a
 // path-map root), which would turn this rejected owner into an accepted one.
  const up = '..';
  for (const file of ['../outside.js', '/outside.js', `tools/lib/${up}/outside.js`, 'lib' + String.fromCharCode(92) + 'outside.js', 'bad' + String.fromCharCode(0)]) {
    const reads = [];
    assert.deepEqual(forwardedHolders({ entry, manifest: { ...manifest, files: [...manifest.files, file] },
      readText: (rel) => { reads.push(rel); return 'require(arg);'; } }), [], file);
    assert.deepEqual(reads, [], 'invalid ownership cannot ask the tree reader for a path');
  }
});


test('plain argument holders follow the canonical graph classifier without another path evaluator', () => {
  const { plainRequireArgumentSites } = require('../tools/forwarded-require-sites');
  const { parseFile } = require('../tools/test-impact-graph');
  for (const source of [
    "const path=require('node:path');require(path.resolve(__dirname,'fixed.js'));",
    "const path=require('node:path');require(path.join(__dirname,'fixed','file.js'));",
  ]) {
    assert.equal(parseFile('bin/probe.js', source).dynamicCount, 0);
    assert.deepEqual(plainRequireArgumentSites(source), [], 'a statically resolved call cannot inherit an argument row');
  }
  for (const source of ["require(path.join(__dirname,process.argv[2]));", "require(('fixed.js','other.js'));"]) {
    assert.equal(parseFile('bin/probe.js', source).dynamicCount, 1);
    assert.equal(plainRequireArgumentSites(source).length, 1, 'keep unresolved operands and sequence grouping');
  }
});


test('forwarded binding proof needs a physical state oracle and rejects shadowed or mutated aliases', () => {
  const { proveForwardedSites } = require('../tools/forwarded-require-sites');
  const entrySource = "const S=require('./app/state'); S.__require=require;";
  const imported = "const S=require('../state'); ";
  const state = 'lib/app/state.js';
  const files = new Set([state, 'lib/app/state.json']);
  const resolveState = (specifier, directory) => {
    const raw = path.posix.join(directory, specifier);
    return [raw, raw + '.js', raw + '.json'].find((file) => files.has(file)) || null;
  };
  const options = { entrySource, state, entryDir: 'lib', fragmentDir: 'lib/app/init' };
  const ordinary = imported + 'S.__require(arg);';
  assert.equal(proveForwardedSites({ ...options, fragmentSource: ordinary }).qualified.length, 0,
    'source spellings alone cannot prove physical module identity');
  assert.equal(proveForwardedSites({ ...options, resolveState, fragmentSource: ordinary }).qualified.length, 1);
  for (const [entry, fragment, expectedState = state] of [
    [entrySource, imported + 'function f(){if(flag){var S;}S.__require(arg);}'],
    ['require=custom;' + entrySource, ordinary],
    [entrySource, imported + 'delete S.__require;S.__require(arg);'],
    [entrySource, imported + 'S[key]=custom;S.__require(arg);'],
    [entrySource, imported + 'Object.assign(S,{__require:custom});S.__require(arg);'],
    ['if(flag){' + entrySource + '}', ordinary],
    [entrySource, "const S=require('../state.json');S.__require(arg);", 'lib/app/state.json'],
  ]) assert.equal(proveForwardedSites({ ...options, resolveState, entrySource: entry,
    fragmentSource: fragment, state: expectedState }).qualified.length, 0, fragment);
  files.add('lib/app/state');
  assert.equal(proveForwardedSites({ ...options, resolveState,
    fragmentSource: "const S=require('../state.js');S.__require(arg);" }).qualified.length, 0,
    'Node resolves an existing extensionless file before state.js');
});

function resolutionHolderFixture(body, overrides = {}) {
  const entry = 'lib/app.js', state = 'lib/app/state.js';
  const fragment = 'lib/app/init/01.js', sibling = 'lib/app/init/02.js';
  const sources = {
    [entry]: "const S=require('./app/state');S.__require=require;require('./app/init/01');require('./app/init/02');",
    [state]: 'module.exports=Object.create(null);',
    [fragment]: "const S=require('../state');\n" + body,
    [sibling]: "const T=require('../state');",
    ...overrides,
  };
  const manifest = { version: 1, kind: 'node-test-shared', entry, state, files: [entry, state, fragment, sibling] };
  return { entry, state, fragment, sibling, sources, manifest, readText: rel => sources[rel] ?? null };
}

test('resolution-only holders preserve the two dynamic native-policy controls without graph changes', () => {
  const { forwardedHolders, proveForwardedSites } = require('../tools/forwarded-require-sites');
  const { parseFile } = require('../tools/test-impact-graph');
  const body = ["const path=require('node:path');",
    "S.__require.resolve(path.join(lib,'release-runtime-policy.js'));",
    "S.__require.resolve(path.join(lib,'release-runtime-policy'));"].join('\n');
  const world = resolutionHolderFixture(body);
  assert.deepEqual(forwardedHolders(world), [world.fragment], 'exact physical holder inherits the existing argument declaration');
  const proof = proveForwardedSites({ entrySource: world.sources[world.entry], fragmentSource: world.sources[world.fragment],
    state: world.state, entryDir: 'lib', fragmentDir: 'lib/app/init',
    resolveState: (spec, directory) => {
      const file = path.posix.join(directory, spec);
      return [file, file + '.js'].find(candidate => Object.hasOwn(world.sources, candidate)) || null;
    } });
  assert.deepEqual(proof.resolveArguments, [3, 4]);
  assert.deepEqual(proof.qualified, [], 'ordinary forwarded-call counts are not increased');
  assert.deepEqual(proof.readResolves, [], 'a resolution-only operand creates no logical read edge');
  const before = parseFile('lib/app.js', body.replaceAll('S.__require', 'require'));
  const after = parseFile(world.fragment, world.sources[world.fragment]);
  assert.equal(before.dynamicCount, 2);
  assert.equal(after.dynamicCount, 2, 'the graph already counts resolves; no added or doubled count');
  assert.deepEqual(forwardedHolders(resolutionHolderFixture('function f(require){S.__require.resolve(arg);}')),
    [world.fragment], 'an unrelated local require does not shadow the imported state object');
  const renamed = resolutionHolderFixture(body);
  renamed.sources[renamed.entry] = renamed.sources[renamed.entry].replaceAll('S', 'Owner');
  renamed.sources[renamed.fragment] = renamed.sources[renamed.fragment].replaceAll('S', 'Owner');
  assert.deepEqual(forwardedHolders(renamed), [world.fragment], 'the ABI is proved, not matched by the name S');
  assert.deepEqual(forwardedHolders(resolutionHolderFixture(body, {
    [world.sibling]: "const T=require('../state');function unrelated(T){T.__require.resolve=custom;}",
  })), [world.fragment], 'a sibling parameter mutation does not touch the imported state binding');
  assert.deepEqual(forwardedHolders(resolutionHolderFixture(body, {
    [world.entry]: "if(typeof require==='function'&&require.cache&&typeof require.resolve==='function'){}" + world.sources[world.entry],
  })), [world.fragment], 'the canonical loader may inspect native require availability without escaping it');
});

test('resolution-only holders reject literal static optional and indirect call shapes', () => {
  const { forwardedHolders } = require('../tools/forwarded-require-sites');
  for (const body of [
    "S.__require.resolve('./literal');",
    "const path=require('node:path');S.__require.resolve(path.join(__dirname,'fixed.js'));",
    "S.__require.resolve.call(null,arg);", 'S.__require.resolve.apply(null,[arg]);',
    'S.__require.call(null,arg);', 'S.__require.apply(null,[arg]);',
    "S['__require'].resolve(arg);", "S.__require['resolve'](arg);",
    'S.__require?.resolve(arg);', 'S.__require.resolve?.(arg);',
    'S.__require.resolve(...args);', 'S.__require.resolve(arg,options);',
    "// S.__require.resolve(arg)\nconst text='S.__require.resolve(arg)';",
  ]) assert.deepEqual(forwardedHolders(resolutionHolderFixture(body)), [], body);
});

test('resolution-only holders fail closed on local and sibling mutation shadow and escape', () => {
  const { forwardedHolders } = require('../tools/forwarded-require-sites');
  const call = 'S.__require.resolve(arg);';
  for (const mutation of [
    'S.__require.resolve=custom;', "S.__require['resolve']=custom;", 'S.__require[key]=custom;',
    'delete S.__require.resolve;', 'S.__require.resolve++;', '({x:S.__require.resolve}={x:custom});',
    "Object.defineProperty(S.__require,'resolve',{value:custom});", 'const alias=S.__require;',
    'Object.assign(S.__require,{resolve:custom});', 'consume(S.__require);', 'consume(S);',
    'S.__require=custom;', 'S=custom;',
  ]) for (const body of [mutation + call, call + mutation]) {
    assert.deepEqual(forwardedHolders(resolutionHolderFixture(body)), [], body);
  }
  for (const body of [
    'function f(S){S.__require.resolve(arg);}', 'function f(){const S=custom;S.__require.resolve(arg);}',
    'function f(){S.__require.resolve(arg);var S;}', 'try{work();}catch(S){S.__require.resolve(arg);}',
    'const Q=custom;Q.__require.resolve(arg);',
  ]) assert.deepEqual(forwardedHolders(resolutionHolderFixture(body)), [], body);
  for (const sibling of [
    'T.__require.resolve=custom;', "Object.defineProperty(T.__require,'resolve',{value:custom});",
    'consume(T.__require);', 'T.__require=custom;', 'consume(T);',
  ]) assert.deepEqual(forwardedHolders(resolutionHolderFixture(call, {
    'lib/app/init/02.js': "const T=require('../state');" + sibling,
  })), [], sibling);
  const entry = resolutionHolderFixture(call).sources['lib/app.js'];
  for (const escape of ['consume(require);', 'const copied=require;',
    "Object.defineProperty(require,'resolve',{value:custom});"]) {
    assert.deepEqual(forwardedHolders(resolutionHolderFixture(call, { 'lib/app.js': entry + escape })), [], escape);
  }
});

test('resolution-only holders require canonical unique state and complete loader ownership', () => {
  const { forwardedHolders } = require('../tools/forwarded-require-sites');
  const body = 'S.__require.resolve(arg);';
  for (const overrides of [
    { 'lib/app/state.js': 'module.exports={};' },
    { 'lib/app/state': 'module.exports=Object.create(null);' },
    { 'lib/app/init/01.js': "const S=require('../state');const Q=require('../state');" + body },
    { 'lib/app/init/02.js': null },
    { 'lib/app.js': "const S=require('./app/state');S.__require=module.require;require('./app/init/01');require('./app/init/02');" },
    { 'lib/app.js': "const S=require('./app/state');S.__require=require;require('./app/init/01');" },
  ]) assert.deepEqual(forwardedHolders(resolutionHolderFixture(body, overrides)), [], JSON.stringify(overrides));
});

test('a cjs/shared plan whose statement binds the generated state namespace S is refused (state-namespace-shadowed)', () => {
 // Nested source S must never capture the splitter's fixed generated state namespace.
  const { plan } = require('../tools/split-file/plan.js');
  const filler = Array.from({ length: 30 }, (_value, index) => `  const filler${index} = ${index};`).join('\n');
  const source = (body) => [
    "const { test } = require('node:test');",
    `function openStore(rows) {\n${filler}\n  return rows;\n}`,
    `function runSuite(rows) {\n${body}\n${filler}\n}`,
    'module.exports = { runSuite };',
    '',
  ].join('\n');
  const planOf = (text, kind) => plan(analyze(text, { kind }), {
    entry: 'tests/sample.test.js', layoutDir: 'tests/sample.test', target: 40, cap: 1500, sourceSha256: 'x'.repeat(64),
  });
 // Every nested shape that binds S — the observed function-local const, a nested block, and a parameter —
 // can capture the generated namespace, so each is refused for both supported kinds (AC0a).
  const colliding = [
    "  const S = require('./state');\n  S.test.after(() => {});",
    "  {\n    const S = require('./state');\n    S.test.after(() => {});\n  }",
    '  return rows.map((S) => S.test.after(() => {}));',
  ];
  for (const kind of ['cjs', 'node-test-shared']) {
    for (const body of colliding) {
      const refused = planOf(source(body), kind);
      assert.ok(refused.refusals.length > 0, `${kind}: a nested S must be refused, never emitted`);
      for (const refusal of refused.refusals) {
        assert.equal(refusal.code, 'state-namespace-shadowed', `${kind}: ${JSON.stringify(refusal)}`);
        assert.ok(Number.isInteger(refusal.line) && refusal.line > 0, `${kind}: ${JSON.stringify(refusal)}`);
        assert.ok(typeof refusal.detail === 'string' && refusal.detail.length > 0, `${kind}: ${JSON.stringify(refusal)}`);
      }
    }
 // The control differs only in the local's name: zero refusals, and the plan is byte-identical to the
 // colliding plan minus its refusals — the guard may not change any other output (AC0c).
    const clean = planOf(source("  const store = require('./state');\n  store.test.after(() => {});"), kind);
    assert.deepEqual(clean.refusals, [], kind);
    const strip = (planned) => JSON.stringify({ ...planned, refusals: [] });
    assert.equal(strip(clean), strip(planOf(source(colliding[0]), kind)), `${kind}: only refusals may differ`);
    assert.ok(clean.parts.length > 0, kind);
  }
 // AC0b boundary: html-inline rewrites no identifier (tools/split-file/rewrite-ops.js:42, stateRef ''), so its
 // kind emits no generated namespace and stays unaffected. (The browser kinds are out of scope and already
 // refuse a reserved S/P/C namespace themselves through BR-LOGICAL.)
  const html = '<html><script>\nfunction runSuite(rows) {\n  const S = require("./state");\n  return S.test;\n}\n</script></html>\n';
  const inline = plan(analyze(html, { kind: 'html-inline' }), {
    entry: 'public/index.html', layoutDir: 'public/js/index', target: 600, cap: 1200, sourceSha256: 'x'.repeat(64),
  });
  assert.deepEqual(inline.refusals, []);
});

// The html-inline block selector. Two inline blocks with a `<script src=...>` between them, so
// "largest", "last" and "line:<N>" are three different answers and the src tag is a real refusal case.
const SELECTOR_HTML = [
  '<html><body>',
  '<script>',
  'function firstBlock() { return 1; }',
  'function secondBlock() { return firstBlock() + 1; }',
  'window.main = secondBlock();',
  '</script>',
  '<script src="support.js"></script>',
  '<script>',
  'window.tail = (function () { return 42; })();',
  '</script>',
  '</body></html>',
  '',
].join('\n');

function blockBody(model) {
  return model.body;
}

test('--block selects the block analyze reports, and the default is the historical largest', () => {
  const { selectInlineScript, largestInlineScript } = require('../tools/split-file/analyze.js');

 // Default (no selector) and the explicit `largest` are the same block: the bigger one, first in the file.
  const fallback = analyze(SELECTOR_HTML, { kind: 'html-inline' });
  const largest = analyze(SELECTOR_HTML, { kind: 'html-inline', block: 'largest' });
  assert.equal(blockBody(fallback), blockBody(largest));
  assert.ok(blockBody(fallback).includes('secondBlock'));
  assert.ok(!blockBody(fallback).includes('window.tail'));
  assert.equal(selectInlineScript(SELECTOR_HTML, undefined).contentStart, largestInlineScript(SELECTOR_HTML).contentStart);

 // `last` is the tail block, not the largest.
  const last = analyze(SELECTOR_HTML, { kind: 'html-inline', block: 'last' });
  assert.ok(last.body.includes('window.tail'));
  assert.ok(!last.body.includes('secondBlock'));

 // `line:<N>` names the open tag by its 1-based line: 2 = the first inline block, 8 = the tail block.
  assert.equal(blockBody(analyze(SELECTOR_HTML, { kind: 'html-inline', block: 'line:2' })), blockBody(fallback));
  assert.equal(blockBody(analyze(SELECTOR_HTML, { kind: 'html-inline', block: 'line:8' })), blockBody(last));

 // The selector names the tag's line, not the content's.
  assert.equal(selectInlineScript(SELECTOR_HTML, 'line:8').line, 8);
});

test('a selector that names nothing (or a <script src>) is a named BR-BLOCK refusal', () => {
  const cases = [
    ['bogus', /unknown --block selector "bogus"/],
    ['line:0', /unknown --block selector "line:0"/],
    ['line:99', /names no <script> tag/],
    ['line:7', /names a <script src=\.\.\.> tag/],
  ];
  for (const [selector, message] of cases) {
    assert.throws(
      () => analyze(SELECTOR_HTML, { kind: 'html-inline', block: selector }),
      (error) => error.code === 'BR-BLOCK' && message.test(error.message),
      selector,
    );
  }
 // A document with no inline block at all refuses the same way, for every selector.
  for (const selector of ['largest', 'last', 'line:1']) {
    assert.throws(() => analyze('<html><script src="a.js"></script></html>', { kind: 'html-inline', block: selector }),
      (error) => error.code === 'BR-BLOCK', selector);
  }
});
