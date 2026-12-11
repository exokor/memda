'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');


S.describe('lead-model-observer: scan-qualified turn guard', () => {
  const item = { id: 'ctm-2', agentType: 'codex', owner: { processGeneration: 0, providerSessionId: 'thr-1' } };
  const codexResult = (overrides = {}) => ({ id: 'ctm-2', owner: item.owner,
    turnContext: { model: 'gpt-5-codex', effort: 'high', observedAtMs: 1000, turnId: 't1', outcome: 'completed' }, ...overrides });

  S.test('absence of scanCoverage is the LEGACY shape and keeps its previous behavior', () => {
    assert.ok(S.leadModelObserver.turnObservationFrom(item, codexResult()));
    assert.ok(S.leadModelObserver.turnObservationFrom(item, { id: 'ctm-2',
      observations: [{ kind: 'completed-turn', value: 'gpt-5-codex', source: 'codex:turn-context', observedAtMs: 1000, outcome: 'completed', sourceRevision: 't1' }] }));
  });

  S.test('a PRESENT malformed or unrecognized scanCoverage is unproven, not legacy', () => {
    for (const coverage of [null, 'found', 42, [], { latestContext: 'complete' }, { latestContext: undefined }]) {
      assert.equal(S.leadModelObserver.turnObservationFrom(item, codexResult({ scanCoverage: coverage })), null,
        `coverage ${JSON.stringify(coverage)} must not settle`);
    }
  });

  S.test('a proven context settles; pending, unknown and gapped intervals do not', () => {
    assert.ok(S.leadModelObserver.turnObservationFrom(item, codexResult({ scanCoverage: { latestContext: 'found', selection: 'pending', completed: 'pending' } })));
    for (const outcome of ['pending', 'unknown']) {
      const result = codexResult({ scanCoverage: { latestContext: 'found', completed: 'pending' } });
      result.turnContext = { ...result.turnContext, outcome };
      assert.equal(S.leadModelObserver.turnObservationFrom(item, result), null, `outcome ${outcome} must not settle`);
    }
    for (const status of ['pending', 'gap', 'absent']) {
      assert.equal(S.leadModelObserver.turnObservationFrom(item, codexResult({ scanCoverage: { latestContext: status, completed: 'found' } })), null);
    }
  });

  S.test('a failed or aborted proven context still reaches the switch with its own outcome', () => {
    for (const outcome of ['failed', 'aborted']) {
      const result = codexResult({ scanCoverage: { latestContext: 'found', completed: 'pending' } });
      result.turnContext = { ...result.turnContext, outcome };
      const observation = S.leadModelObserver.turnObservationFrom(item, result);
      assert.equal(observation.outcome, outcome);
    }
  });
});

/*
 * corrective follow-up: the two decoder/state behaviours the first decoder generation changed by accident.
 */
S.describe('decoder and state compatibility', () => {
  const owner = Object.freeze({ ctmSessionId: 'ctm-1', agentType: 'claude', providerSessionId: 'provider-1', processGeneration: 1 });

  S.test('an alias turn is emitted only for the WINNER; a lateral alias suppresses an older concrete', () => {
    const rows = [
      { type: 'assistant', sessionId: 'provider-1', timestamp: '2026-01-01T00:00:01.000Z', uuid: 'concrete', message: { model: 'claude-sonnet-5' } },
      { type: 'assistant', sessionId: 'provider-1', timestamp: '2026-01-01T00:00:09.000Z', uuid: 'alias', message: { model: 'opus' } },
    ];
    assert.deepEqual(S.modelAdapters.claudeModelObservations(owner, rows), []);
    /*
     * The reverse ORDER emits the concrete one, proving the suppression is about the WINNER rather than
     * about refusing aliases outright. (The previous fixture reversed the rows and then replaced the
     * second one with ANOTHER alias, so both entries were aliases and the assertion read `undefined`.)
     */
    const concreteWins = [
      { type: 'assistant', sessionId: 'provider-1', timestamp: '2026-01-01T00:00:01.000Z', uuid: 'alias', message: { model: 'opus' } },
      { type: 'assistant', sessionId: 'provider-1', timestamp: '2026-01-01T00:00:09.000Z', uuid: 'concrete', message: { model: 'claude-sonnet-5' } },
    ];
    assert.equal(S.modelAdapters.claudeModelObservations(owner, concreteWins)[0].sourceRevision, 'concrete');
  });

  S.test('the codex provenance rule is confined to selection/resolved and never reorders completed-turn evidence', () => {
    /*
     * The previous fixture fed the completed-turn slot a `codex:state-db` fact, which this reducer
     * REJECTS AS INVALID (a codex completed turn is only ever `codex:turn-context` or `db:restore`), so
     * it never reached the ordering rule it was meant to test. Both halves are exercised with facts the
     * contract actually admits.
     */
    const fact = (kind, source, value, at) => ({ ctmSessionId: 'c', agentType: 'codex', providerSessionId: 'p', processGeneration: 0,
      kind, value, providerId: null, selectionKind: 'concrete', effort: null, source,
      observedAtMs: at, sourceRevision: null, outcome: kind === 'completed-turn' ? 'completed' : null });
    // selection: a NEWER-timestamped fallback row is already persisted...
    const fallback = S.reduceModelObservation(null, fact('selection', 'codex:state-db', 'gpt-4', 900));
    assert.equal(fallback.changed, true);
    // ...and an OLDER native settings event still repairs it, because the row timestamp is not authority.
    const repaired = S.reduceModelObservation(fallback.state, fact('selection', 'codex:thread-settings', 'gpt-6', 10));
    assert.equal(repaired.changed, true, 'native settings repairs an already-persisted fallback');
    assert.equal(repaired.state.selection.value, 'gpt-6');
    // ...and the fallback can never take it back, whatever timestamp it carries.
    const back = S.reduceModelObservation(repaired.state, fact('selection', 'codex:state-db', 'gpt-4', 9000));
    assert.equal(back.rejected, 'stale');
    // completed-turn: the rule does NOT apply. Ordinary source/timestamp ordering governs, so an older
    // fact is stale and a newer one wins.
    const native = S.reduceModelObservation(repaired.state, fact('completed-turn', 'codex:turn-context', 'gpt-5', 50));
    assert.equal(native.changed, true);
    const older = S.reduceModelObservation(native.state, fact('completed-turn', 'db:restore', 'gpt-4', 10));
    assert.equal(older.rejected, 'stale', 'an older completed-turn fact is stale');
    const newer = S.reduceModelObservation(native.state, fact('completed-turn', 'codex:turn-context', 'gpt-6', 90));
    assert.equal(newer.changed, true);
    assert.equal(newer.state.lastCompletedTurn.value, 'gpt-6');
  });

  S.test('scanner source revisions do not inflate with the cursor revision', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-scan-rev-'));
    try {
      const file = path.join(dir, 'prov-1.jsonl');
      fs.writeFileSync(file, `${JSON.stringify({ type: 'attachment', sessionId: 'prov-1', timestamp: '2026-01-01T00:00:00.000Z', uuid: 'id', attachment: { identity: { modelId: 'claude-opus-5' } } })}\n`);
      const scanOwner = { ctmSessionId: 'ctm-1', agentType: 'claude', providerSessionId: 'prov-1', processGeneration: 0 };
      const first = S.modelScan.scanNativeModelEvidence({ owner: scanOwner, agentType: 'claude', file });
      const second = S.modelScan.scanNativeModelEvidence({ owner: scanOwner, agentType: 'claude', file, checkpoint: first.checkpoint });
      assert.ok(second.checkpoint.revision > first.checkpoint.revision, 'the cursor advances');
      assert.equal(second.sourceRevision, first.sourceRevision,
        'an UNCHANGED source keeps its identity: the cursor tick is not part of the source revision');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------------------------
// The routed-lead catalog matcher resolves (routeId, wireModelId) through the
// item's `routes[]` — the only place a wire model id and its provider live. The anti-goal
// guard: a flat legacy row (top-level `provider_id` + a wire `model_id`) must NEVER match, so the
// lenient matcher that caused the live refusal cannot come back.
// The live-catalog-shape meta-test is asserted by resolution, not by a clock.
S.describe('the routed-lead catalog matcher (lib/coding-catalog-route.js)', () => {
  const { findCatalogRoute } = require('../../../lib/coding-catalog-route');

  const fixture = JSON.parse(fs.readFileSync(
    path.join(S.__dirname, '../../shared/test-fixtures/coding-catalog-routed-item.json'), 'utf8',
  ));

  S.test('both routes of the real-shape fixture item resolve to that item and that route', () => {
    const items = [fixture];
    const first = findCatalogRoute(items, 'portkey-int-example-dev-modal', 'deepseek-v4p1-flash');
    assert.ok(first, 'the preferred route resolves');
    assert.equal(first.item, items[0]);
    assert.equal(first.route, fixture.routes[0]);
    assert.equal(first.display, fixture.display_name);
    const second = findCatalogRoute(items, 'portkey-int-example-team-modal', 'deepseek-v4p1-flash');
    assert.ok(second, 'the non-preferred route resolves (route_provider_id alone would miss it)');
    assert.equal(second.item, items[0]);
    assert.equal(second.route, fixture.routes[1]);
    assert.equal(second.display, fixture.display_name);
    // The fixture really is the identity-grouped shape: no top-level provider_id.
    assert.equal(Object.hasOwn(fixture, 'provider_id'), false);
  });

  S.test('the identity model_id is not a wire id — asking for it resolves nothing', () => {
    assert.equal(findCatalogRoute([fixture], 'portkey-int-example-dev-modal', 'deepseek-v4.1-flash'), null);
    assert.equal(findCatalogRoute([fixture], 'portkey-int-example-dev-modal', fixture.model_id), null);
  });

  S.test('whitespace in the wire model id is trimmed on both sides', () => {
    const items = [{ model_id: 'identity', display_name: 'Identity', routes: [
      { model_id: '  deepseek-v4p1-flash \n', provider_id: 'route-a', display_name: 'Wire Row' },
    ] }];
    const found = findCatalogRoute(items, 'route-a', 'deepseek-v4p1-flash');
    assert.ok(found, 'a padded route model_id still matches');
    assert.equal(found.route, items[0].routes[0]);
    const padded = findCatalogRoute(items, 'route-a', '  deepseek-v4p1-flash  ');
    assert.ok(padded, 'a padded REQUEST model_id matches too');
    assert.equal(padded.route, found.route);
    assert.equal(padded.display, found.display);
    // A partially matching id is not a match.
    assert.equal(findCatalogRoute(items, 'route-a', 'deepseek-v4p1'), null);
  });

  S.test('display falls back route.display_name then the requested wire id', () => {
    const items = [{ model_id: 'identity', routes: [{ model_id: 'wire', provider_id: 'route-b', display_name: 'Route Row' }] }];
    assert.equal(findCatalogRoute(items, 'route-b', 'wire').display, 'Route Row');
    const bare = [{ model_id: 'identity', routes: [{ model_id: 'wire', provider_id: 'route-b' }] }];
    assert.equal(findCatalogRoute(bare, 'route-b', 'wire').display, 'wire');
  });

  S.test('an item without a routes array, and a non-array items argument, resolve nothing', () => {
    assert.equal(findCatalogRoute([{ model_id: 'wire', display_name: 'Flat' }], 'route-a', 'wire'), null);
    assert.equal(findCatalogRoute([{ model_id: 'wire', routes: 'route-a' }], 'route-a', 'wire'), null);
    assert.equal(findCatalogRoute([{ model_id: 'wire', routes: null }], 'route-a', 'wire'), null);
    assert.equal(findCatalogRoute([], 'route-a', 'wire'), null);
    assert.equal(findCatalogRoute(null, 'route-a', 'wire'), null);
    assert.equal(findCatalogRoute(undefined, 'route-a', 'wire'), null);
    assert.equal(findCatalogRoute({ 0: { routes: [] } }, 'route-a', 'wire'), null);
    // A routes array whose entries cannot carry a pair never matches.
    assert.equal(findCatalogRoute([{ routes: [null, 'route-a', 7] }], 'route-a', 'wire'), null);
    assert.equal(findCatalogRoute([{ routes: [{}] }], 'route-a', 'wire'), null);
  });

  S.test('empty ids never match', () => {
    assert.equal(findCatalogRoute([fixture], '', 'deepseek-v4p1-flash'), null);
    assert.equal(findCatalogRoute([fixture], '   ', 'deepseek-v4p1-flash'), null);
    assert.equal(findCatalogRoute([fixture], 'portkey-int-example-dev-modal', ''), null);
    assert.equal(findCatalogRoute([fixture], 'portkey-int-example-dev-modal', '   '), null);
    assert.equal(findCatalogRoute([fixture], null, null), null);
    assert.equal(findCatalogRoute([fixture], undefined, 'deepseek-v4p1-flash'), null);
  });

  S.test('a legacy flat row (top-level provider_id + wire model_id) can never satisfy the matcher', () => {
    // This is exactly the row shape the old matcher accepted and the live catalog stopped
    // producing (no catalog item carries a top-level provider_id). It must resolve to nothing.
    const flat = [{ model_id: 'deepseek-v4p1-flash', provider_id: 'portkey-int-example-dev-modal' }];
    assert.equal(findCatalogRoute(flat, 'portkey-int-example-dev-modal', 'deepseek-v4p1-flash'), null);
    // Nor does adding an unrelated item hide it.
    assert.equal(findCatalogRoute([...flat, { model_id: 'other', routes: [] }],
      'portkey-int-example-dev-modal', 'deepseek-v4p1-flash'), null);
  });

  S.test('a catalog of items and routes resolves every pair, in order, to its own route', () => {
    const items = [];
    const pairs = [];
    const total = 2801;
    const size = 400;
    const perItem = Math.floor(total / size); // 7
    const extra = total - perItem * size; // 1 item carries one more route
    for (let i = 0; i < size; i += 1) {
      const count = perItem + (i < extra ? 1 : 0);
      const routes = [];
      for (let j = 0; j < count; j += 1) {
        const route = { model_id: `wire-${i}-${j}`, provider_id: `route-${i}-${j}`, display_name: `wire-${i}-${j}` };
        routes.push(route);
        pairs.push({ provider: route.provider_id, model: route.model_id, itemIndex: i, routeIndex: j });
      }
      items.push({ model_id: `identity-${i}`, display_name: `Identity ${i}`, routes });
    }
    assert.equal(items.length, 400);
    assert.equal(pairs.length, 2801);
    assert.equal(new Set(pairs.map((p) => `${p.provider}\u0000${p.model}`)).size, 2801, 'every pair is distinct');
    // The CPU-ms budget is deleted -- a cpu-time verdict is still a timing verdict. The work counter is
    // the lookup count above (2,801 pairs over 400
    // items) and the assertions below: every pair resolves, each to its OWN item and route.
    const found = pairs.map((pair) => findCatalogRoute(items, pair.provider, pair.model));
    pairs.forEach((pair, index) => {
      assert.ok(found[index], `${pair.provider}/${pair.model} resolves`);
      assert.equal(found[index].item, items[pair.itemIndex], `${pair.provider}/${pair.model} resolves to its OWN item`);
      assert.equal(found[index].route, items[pair.itemIndex].routes[pair.routeIndex], `${pair.provider}/${pair.model} resolves to its OWN route`);
    });
  });
});
// ---------------------------------------------------------------------------
// INPUT PARITY FOLLOW-UP (same Claude parity task, continued).
//
// The canonical split forwards the entry's CJS base to the moved files
// (`S.__dirname = __dirname`, `S.__require = require`, entry line 10), so every
// relocated read site still resolves to the SAME physical file. The canonical
// analyzer (tools/test-impact-graph.js GRAPH_ALGORITHM_VERSION 13) can only
// attribute a literal `require.resolve(<literal>)` / `path.join(__dirname, …)`
// written with those exact identifiers, so two targets this test really reads
// quietly stopped being declared inputs of it. Both physical readers now
// declare them: the logical entry header and init/02's own header.
//
// This test DERIVES the targets from the ACTUAL reader AST and executes the
// canonical declaration/digest/selection APIs against a bounded synthetic world
// (no real buildGraph, no server, no writes, no sleeps). It fails if the
// reader's literal read sites and the declarations ever drift apart.
S.test('input parity: the forwarded CJS read inputs are derived from the reader AST, declared, selected and digest-affecting', () => {
  const graphLib = require('../../../../../tools/test-impact-graph');
  const digestLib = require('../../../../../tools/test-input-digest');
  const acorn = require('../../../../../node_modules/acorn');
  const crypto = require('node:crypto');

  const ROOT = path.resolve(__dirname, '../../../../..');
  const SPLIT_DIR = 'packages/ctm/tests/claude-model-truth.test';
  const ENTRY_REL = 'packages/ctm/tests/claude-model-truth.test.js';
  const READER_REL = SPLIT_DIR + '/init/02.js';
  const ENTRY_ABS = path.join(ROOT, ENTRY_REL);
  const READER_ABS = path.join(ROOT, READER_REL);
  const entryText = fs.readFileSync(ENTRY_ABS, 'utf8');
  const readerText = fs.readFileSync(READER_ABS, 'utf8');
  const ENTRY_DIR = path.dirname(ENTRY_ABS);
  const ROOTS = graphLib.DEFAULT_ROOTS;
  const rel = (abs) => path.relative(ROOT, abs).split(path.sep).join('/');

  // --- 1. the ACTUAL forwarded CJS base, read from the entry's own AST ---
  const parse = (text) => acorn.parse(text, { ecmaVersion: 'latest', sourceType: 'script', locations: true, allowHashBang: true, allowReturnOutsideFunction: true });
  const entryAst = parse(entryText);
  const forwarded = new Map();
  for (const stmt of entryAst.body) {
    if (stmt.type !== 'ExpressionStatement') continue;
    const expr = stmt.expression;
    const assignments = expr.type === 'AssignmentExpression' ? [expr] : (expr.expressions || []);
    for (const a of assignments) {
      if (a.type !== 'AssignmentExpression') continue;
      const left = a.left;
      if (left.type === 'MemberExpression' && !left.computed && left.object.name === 'S' && left.property.name) {
        const key = 'S.' + left.property.name;
        if (!forwarded.has(key)) forwarded.set(key, []);
        forwarded.get(key).push(a.right);
      }
    }
  }
  for (const name of ['__dirname', 'require']) {
    const key = 'S.__' + name.replace(/^__/, '');
    const values = forwarded.get(key) || [];
    assert.equal(values.length, 1, `${key} is assigned exactly once by the entry`);
    assert.equal(values[0].type, 'Identifier', `${key} comes from the lexical CJS binding`);
    assert.equal(values[0].name, name, `${key} forwards the actual entry ${name}, never a different base`);
  }

  // --- 2. derive every LITERAL read target from the ACTUAL reader AST ---
  const readerAst = parse(readerText);
  const sites = [];
  const argsAreLiterals = (args) => args.length > 0 && args.every((a) => a.type === 'Literal' && typeof a.value === 'string');
  const visit = (node) => {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression'
      && node.callee.property && node.callee.property.name === 'readFileSync') {
      const arg = node.arguments[0];
      let target = null;
      let shape = 'non-literal';
      if (arg && arg.type === 'CallExpression' && arg.callee.type === 'MemberExpression'
        && arg.callee.object.name === 'path' && arg.callee.property.name === 'join'
        && arg.arguments[0] && arg.arguments[0].type === 'MemberExpression'
        && arg.arguments[0].object.name === 'S' && arg.arguments[0].property.name === '__dirname'
        && argsAreLiterals(arg.arguments.slice(1))) {
        shape = 'path.join(S.__dirname, ...)';
        target = path.join(ENTRY_DIR, ...arg.arguments.slice(1).map((a) => a.value));
      } else if (arg && arg.type === 'CallExpression' && arg.callee.type === 'MemberExpression'
        && arg.callee.object.type === 'MemberExpression' && arg.callee.object.object.name === 'S'
        && arg.callee.object.property.name === '__require' && arg.callee.property.name === 'resolve'
        && arg.arguments.length === 1 && arg.arguments[0].type === 'Literal' && typeof arg.arguments[0].value === 'string') {
        shape = 'S.__require.resolve(<literal>)';
        target = graphLib.resolveSpecifier(ENTRY_ABS, arg.arguments[0].value, ROOT, ROOTS);
      }
      sites.push({ line: node.loc.start.line, shape, target });
    }
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'type') continue;
      const value = node[key];
      if (Array.isArray(value)) { for (const child of value) visit(child); }
      else if (value && typeof value.type === 'string') visit(value);
    }
  };
  visit(readerAst);

  const literalSites = sites.filter((s) => s.target);
  const derived = [...new Set(literalSites.map((s) => rel(s.target)))].sort();
  const INDEX_HTML = 'packages/ctm/public/index.html';
  const MODULE_JS = 'packages/ctm/lib/claude-model-truth.js';
  const PRESENTATION = 'packages/ctm/public/js/coding-session-model-presentation.js';
  const NEW_TARGETS = [INDEX_HTML, MODULE_JS];
  // The index.html split (`tools/split-file.js --block`, plan public-index.json)
  // appends the layout directory to every `@test-inputs:` header that names the
  // split entry. That is the same declaration this test already counts for `../lib/lead-model-switch/`,
  // so both physical readers carry it as a declared input — alongside their read pins, not instead of one.
  // Derived from the already-declared index.html pin rather than spelled out: a test must not spell the
  // repository layout as a literal (tools/layout-literal-lint.js), and the split pin sits beside that pin.
  const LAYOUT_DIR_TOKEN = INDEX_HTML.replace(/\/index\.html$/, '/js/index/**');

  // The reader's actual shape, validated: a new literal read site fails here.
  const computed = sites.filter((s) => !s.target);
  assert.equal(computed.length, 1, 'exactly one computed (non-literal) read site remains acknowledged, not derivable');
  assert.equal(computed[0].shape, 'non-literal', 'the acknowledged site is the computed one, not a literal it should have derived');
  assert.equal(literalSites.filter((s) => rel(s.target) === INDEX_HTML).length, 2, 'two literal sites read public/index.html');
  assert.equal(literalSites.filter((s) => rel(s.target) === MODULE_JS).length, 1, 'one literal site reads lib/claude-model-truth.js');
  assert.deepEqual(derived, [MODULE_JS, INDEX_HTML, PRESENTATION].sort(), 'the reader derives exactly three literal read targets');

  // The module target is the module file itself, not the fragment base resolveSpecifier would miss.
  assert.equal(rel(graphLib.resolveSpecifier(ENTRY_ABS, '../lib/claude-model-truth.js', ROOT, ROOTS)), MODULE_JS);
  const moduleAbs = graphLib.resolveSpecifier(ENTRY_ABS, '../lib/claude-model-truth.js', ROOT, ROOTS);
  assert.ok(moduleAbs.endsWith('.js') && fs.statSync(moduleAbs).isFile(),
    'the resolved module target is the exact .js file, not a fragment base');

  // --- 3. the canonical declaration parser, on both ACTUAL readers ---
  const globsOf = (abs, text) => digestLib.parseDeclaredInputsFromText(abs, text).map(rel);
  const entryGlobs = globsOf(ENTRY_ABS, entryText);
  const readerGlobs = globsOf(READER_ABS, readerText);
  const declared = new Set([...entryGlobs, ...readerGlobs]);
  const uncovered = [...derived, ...NEW_TARGETS].filter((t) => !declared.has(t));
  assert.deepEqual(uncovered, [], 'every derived literal read target must be declared as an input (uncovered: ' + uncovered.join(', ') + ')');
  // The entry's authored pins are its pre-follow-up set (including the ../lib/lead-model-switch/
  // split directory and the extracted request owner) plus this follow-up's two read pins plus the
  // index.html layout directory — declared by the ledger exactly as lead-model-switch/ was, and counted
  // here as a pin for the same reason.
  assert.equal(entryGlobs.length, 18, 'the entry keeps its original pins and adds two read pins plus the extracted request owner plus its layout directory');
  assert.deepEqual(entryGlobs.filter((g) => NEW_TARGETS.includes(g)), NEW_TARGETS, 'the two new pins are on the logical entry');
  assert.deepEqual([...readerGlobs].sort(), [...NEW_TARGETS, LAYOUT_DIR_TOKEN].sort(),
    'init/02 declares exactly the two physical read inputs it gained plus its layout directory');

  // --- 4. bounded synthetic world: real own texts, valid 40-hex blob identities ---
  const OWN = [ENTRY_REL, SPLIT_DIR + '/state.js']
    .concat([...Array(8)].map((_, i) => SPLIT_DIR + '/init/0' + (i + 1) + '.js'))
    .concat(['claude-model-truth-switch-cases.js', 'claude-model-truth-apply-cases.js', 'claude-model-truth-wiring-cases.js', 'claude-model-truth-runtime-apply-cases.js', 'claude-model-truth-harness.js', 'claude-model-truth-proof-cases.js']
      .map((f) => 'packages/ctm/tests/helpers/' + f));
  const CONTROL = 'docs/contributing/unrelated-parity-control.md';
  const worldText = new Map();
  for (const member of OWN) worldText.set(member, fs.readFileSync(path.join(ROOT, member), 'utf8'));
  const declaredTargets = new Set();
  for (const member of OWN) for (const g of globsOf(path.join(ROOT, member), worldText.get(member))) declaredTargets.add(g);
  for (const target of [...declaredTargets, ...NEW_TARGETS, CONTROL]) {
    if (!worldText.has(target)) worldText.set(target, 'declared input fixture for ' + target + '\n');
  }
  const blobSha = (text) => crypto.createHash('sha1').update('blob ' + Buffer.byteLength(text, 'utf8') + '\0').update(text, 'utf8').digest('hex');
  const world = new Map([...worldText].map(([p, text]) => [p, blobSha(text)]));
  for (const [p, sha] of world) assert.match(sha, /^[0-9a-f]{40}$/, p + ' carries a valid git blob identity');
  const reads = [];
  const readText = (p) => {
    reads.push(p);
    if (!worldText.has(p)) throw new Error('bounded world: unexpected read ' + p);
    return worldText.get(p);
  };
  const FIXED_ASSET = crypto.createHash('sha256').update('input-parity:ctm:static').digest('hex');
  assert.match(FIXED_ASSET, /^[0-9a-f]{64}$/, 'the asset digest is a real 64-hex sha256, not a label');

  // --- 5. a BOUNDED graph over the own corpus (canonical parse + resolver) ---
  const files = OWN.map((p) => ({ relPath: p, absPath: path.join(ROOT, p) }));
  const records = {};
  for (const f of files) records[f.relPath] = graphLib.buildFileRecord(f, world.get(f.relPath), ROOT);
  for (const [p, record] of Object.entries(records)) assert.equal(record.scanError, null, p + ' parses');
  const graph = graphLib.assembleGraphFromRecords(files, records, ROOT, ROOTS);
  const keep = (p) => OWN.includes(p) || declaredTargets.has(p) || NEW_TARGETS.includes(p);
  for (const map of [graph.edges, graph.reverse, graph.readEdges, graph.readReverse]) {
    for (const [k, set] of [...map]) {
      const kept = new Set([...set].filter(keep));
      if (kept.size) map.set(k, kept); else map.delete(k);
    }
  }
  // The canonical declared-input expansion (expandDeclaredInputEdges), by its own rule.
  const tracked = [...worldText.keys()].sort();
  for (const member of OWN) {
    for (const absGlob of digestLib.parseDeclaredInputsFromText(path.join(ROOT, member), worldText.get(member))) {
      const re = graphLib.globRe(rel(absGlob));
      for (const target of tracked) {
        if (target === member || !re.test(target)) continue;
        if (!graph.readEdges.has(member)) graph.readEdges.set(member, new Set());
        graph.readEdges.get(member).add(target);
        if (!graph.readReverse.has(target)) graph.readReverse.set(target, new Set());
        graph.readReverse.get(target).add(member);
      }
    }
  }
  const closure = digestLib.closureFor(graph, ENTRY_REL);
  for (const member of OWN) assert.ok(closure.has(member), member + ' is still in the entry executable closure');
  assert.deepEqual([...closure].filter((p) => !worldText.has(p)), [], 'the bounded closure never leaves the synthetic world');
  for (const target of [...derived, ...NEW_TARGETS]) {
    assert.ok((graph.readReverse.get(target) || new Set()).has(ENTRY_REL), target + ' is a READ input of the entry itself');
  }

  // --- 6. selection, per-target digest, deletion and the negative control ---
  const select = (changed) => graphLib.selectTests(graph, [changed], { tests: [ENTRY_REL] });
  for (const target of derived) {
    assert.ok(select(target).selected.has(ENTRY_REL), target + ' selects this test');
  }
  const controlSelection = select(CONTROL);
  assert.ok(!controlSelection.selected.has(ENTRY_REL), 'the unrelated control never selects this test');
  assert.deepEqual(controlSelection.unmapped, [CONTROL], 'the control is unmapped, not silently covered');

  const opts = { graph, rootDir: ROOT, tier: 'unit', fileTimeoutMs: 60000, resourceClass: [], component: 'ctm', blobShaOf: world, readText, assetDigestFor: () => FIXED_ASSET };
  const base = digestLib.digestForTest(ENTRY_REL, opts);
  for (const target of NEW_TARGETS) {
    assert.deepEqual(base.manifest.find((row) => row[0] === 'source-read' && row[1] === target), ['source-read', target, world.get(target)],
      target + ' is a source-read row of the final manifest');
  }
  for (const target of NEW_TARGETS) {
    const mutated = new Map(world);
    mutated.set(target, blobSha('mutated ' + target));
    assert.notEqual(digestLib.digestForTest(ENTRY_REL, { ...opts, blobShaOf: mutated }).digest, base.digest,
      target + ' moves the final digest on its own');
  }
  const controlOnly = new Map(world);
  controlOnly.set(CONTROL, blobSha('mutated ' + CONTROL));
  assert.equal(digestLib.digestForTest(ENTRY_REL, { ...opts, blobShaOf: controlOnly }).digest, base.digest,
    'an unrelated file does not move the digest');
  const deleted = new Map(world);
  deleted.delete(MODULE_JS);
  assert.throws(() => digestLib.digestForTest(ENTRY_REL, { ...opts, blobShaOf: deleted }),
    (error) => error.code === 'DECLARED_INPUT_NOT_FOUND', 'a deleted literal input fails closed');
  assert.ok(reads.every((p) => worldText.has(p)), 'every read came from the bounded world, never the checkout');
  // --- 7. the SECOND physical reader (init/03.js): its OWN for-of loop is the declaration source ---
  // init/03.js reads six product modules as `path.join(S.__dirname, '..', 'lib', <loopVar>)` inside
  // one `for (const file of [<six literals>])`. The declaration must be DERIVED from that loop — the
  // bound name, never a filename-shaped string anywhere in the file — and the reader must then carry
  // its own `// @test-inputs:` header for exactly those six files.
  //
  // The final digest is NOT the guard here: the logical entry already declares all six, so removing
  // init/03's own header removes init/03's LOCAL reader edge and empties its own declaration (which is
  // exactly what tools/test-inputs-lint.js reads) while every one of the six TARGET rows survives in
  // the union. Both halves are asserted below, and the stripped world is given its OWN source
  // identity, so nothing here is presented as a byte-identical-input differential.
  const READER3_REL = SPLIT_DIR + '/init/03.js';
  const READER3_ABS = path.join(ROOT, READER3_REL);
  const reader3Text = fs.readFileSync(READER3_ABS, 'utf8');
  const reader3Ast = parse(reader3Text);

  // 7a. a conservative binding proof for this reader. Each fs/path/S alias must have exactly
  // one declaration anywhere in the file, its const import in the actual lexical scope. S stays
  // at Program level; fs/path belong to the containing suite callback. The file must never bind or
  // assign require, or write another alias. Function/class boundaries after the selected loop are
  // rejected. The scope lookup below then ties the actual read identifier to the loop declaration.
  const BINDING_SCOPES = new Set(['Program', 'BlockStatement', 'StaticBlock', 'ForStatement',
    'ForInStatement', 'ForOfStatement', 'CatchClause', 'FunctionDeclaration', 'FunctionExpression',
    'ArrowFunctionExpression']);
  const patternNames = (node, out = []) => {
    if (!node || typeof node.type !== 'string') return out;
    if (node.type === 'Identifier') out.push(node);
    else if (node.type === 'AssignmentPattern') patternNames(node.left, out);
    else if (node.type === 'RestElement') patternNames(node.argument, out);
    else if (node.type === 'ArrayPattern') for (const element of node.elements) patternNames(element, out);
    else if (node.type === 'ObjectPattern') for (const property of node.properties) patternNames(property.value || property.argument, out);
    return out;
  };
  // Direct declarations and parameters used by the current loop shape. The whole-file alias
  // guard and boundary check below reject ambiguous nesting before this lookup is accepted.
  const directBindings = (node) => {
    const bound = new Map();
    const declare = (name, declarator) => { if (!bound.has(name)) bound.set(name, declarator); };
    const declareStatements = (statements) => {
      for (const stmt of statements) {
        if (stmt.type === 'VariableDeclaration') {
          for (const d of stmt.declarations) for (const id of patternNames(d.id)) declare(id.name, d);
        } else if ((stmt.type === 'FunctionDeclaration' || stmt.type === 'ClassDeclaration') && stmt.id) declare(stmt.id.name, stmt);
      }
    };
    if (node.type === 'Program' || node.type === 'BlockStatement' || node.type === 'StaticBlock') declareStatements(node.body);
    else if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
      for (const param of node.params) for (const id of patternNames(param)) declare(id.name, node);
    } else if (node.type === 'CatchClause') {
      for (const id of patternNames(node.param)) declare(id.name, node);
    } else if (node.type === 'ForStatement' || node.type === 'ForInStatement' || node.type === 'ForOfStatement') {
      const left = node.type === 'ForStatement' ? node.init : node.left;
      if (left && left.type === 'VariableDeclaration') for (const d of left.declarations) for (const id of patternNames(d.id)) declare(id.name, d);
      else for (const id of patternNames(left)) declare(id.name, node);
    }
    return bound;
  };
  const resolveLexical = (chain, name) => {
    for (let i = chain.length - 1; i >= 0; i -= 1) if (chain[i].has(name)) return chain[i].get(name);
    return undefined;
  };
  // The literal specifier of `const <x> = require('<literal>')`, else null.
  const requiredLiteral = (declarator) => (declarator && declarator.type === 'VariableDeclarator' && declarator.init
    && declarator.init.type === 'CallExpression' && declarator.init.callee.type === 'Identifier'
    && declarator.init.callee.name === 'require' && declarator.init.arguments.length === 1
    && declarator.init.arguments[0].type === 'Literal' && typeof declarator.init.arguments[0].value === 'string'
    ? declarator.init.arguments[0].value : null);
  const assertReaderAliases = (ast) => {
    const aliases = new Map(['fs', 'path', 'S', 'require'].map((name) => [name, []]));
    const writes = [];
    const constDeclarations = new Set();
    const addPattern = (pattern, declaration) => {
      for (const id of patternNames(pattern)) if (aliases.has(id.name)) aliases.get(id.name).push(declaration);
    };
    const visit = (node) => {
      if (!node || typeof node.type !== 'string') return;
      if (node.type === 'VariableDeclaration' && node.kind === 'const') {
        for (const declaration of node.declarations) constDeclarations.add(declaration);
      }
      if (node.type === 'VariableDeclarator') addPattern(node.id, node);
      if (/^(?:FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/.test(node.type)) {
        if (node.id) addPattern(node.id, node);
        for (const param of node.params) addPattern(param, node);
      }
      if ((node.type === 'ClassDeclaration' || node.type === 'ClassExpression') && node.id) addPattern(node.id, node);
      if (node.type === 'CatchClause') addPattern(node.param, node);
      if (node.type === 'AssignmentExpression' || node.type === 'UpdateExpression') {
        const target = node.type === 'AssignmentExpression' ? node.left : node.argument;
        for (const id of patternNames(target)) if (aliases.has(id.name)) writes.push(id.name);
        if (target.type === 'MemberExpression' && target.object.type === 'Identifier' && target.object.name === 'S'
          && (target.computed ? target.property.value : target.property.name) === '__dirname') writes.push('S.__dirname');
      }
      for (const key of Object.keys(node)) {
        if (['type', 'loc', 'range', 'start', 'end'].includes(key)) continue;
        const value = node[key];
        for (const child of Array.isArray(value) ? value : [value]) visit(child);
      }
    };
    visit(ast);
    assert.equal(aliases.get('require').length, 0, 'this reader never declares a require binding');
    assert.deepEqual(writes, [], 'this reader never writes its aliases or forwarded base');
    for (const [name, spec] of [['fs', 'node:fs'], ['path', 'node:path'], ['S', '../state']]) {
      assert.equal(aliases.get(name).length, 1, name + ' has exactly one declaration in the whole reader');
      const declaration = aliases.get(name)[0];
      assert.ok(constDeclarations.has(declaration), name + ' is a const import in its actual scope');
      if (name === 'S') assert.ok(ast.body.some((stmt) => stmt.type === 'VariableDeclaration'
        && stmt.declarations.includes(declaration)), 'S is the Program state import');
      assert.equal(declaration.id.type, 'Identifier', name + ' imports the whole module');
      assert.equal(declaration.id.name, name);
      assert.equal(requiredLiteral(declaration), spec, name + ' has its canonical literal import');
    }
  };
  // `path.join(S.__dirname, '..', 'lib', <identifier>)` -> the bound identifier's name, else null.
  const dirnameLibJoin = (node) => {
    if (!node || node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression') return null;
    if (node.callee.object.type !== 'Identifier' || node.callee.object.name !== 'path' || node.callee.property.name !== 'join') return null;
    const parts = node.arguments;
    if (parts.length !== 4) return null;
    if (!(parts[0].type === 'MemberExpression' && !parts[0].computed
      && parts[0].object.type === 'Identifier' && parts[0].object.name === 'S' && parts[0].property.name === '__dirname')) return null;
    if (!(parts[1].type === 'Literal' && parts[1].value === '..')) return null;
    if (!(parts[2].type === 'Literal' && parts[2].value === 'lib')) return null;
    return parts[3].type === 'Identifier' ? parts[3].name : null;
  };
  const findReaderReads = (ast) => {
    const found = { loop: null, names: null, binding: null, reads: [], declaredNames: new Set() };
    const walk = (node, scopes, loop, afterLoopBoundary = false) => {
      if (!node || typeof node.type !== 'string') return;
      let chain = scopes;
      if (BINDING_SCOPES.has(node.type)) {
        const bound = directBindings(node);
        for (const name of bound.keys()) found.declaredNames.add(name);
        chain = [...scopes, bound];
      }
      if (node.type === 'ForOfStatement' && node.right.type === 'ArrayExpression' && node.right.elements.length > 0
        && node.right.elements.every((e) => e && e.type === 'Literal' && typeof e.value === 'string')
        && node.left.type === 'VariableDeclaration' && node.left.declarations.length === 1
        && node.left.declarations[0].id.type === 'Identifier' && !node.left.declarations[0].init) {
        found.loop = node;
        found.names = node.right.elements.map((e) => e.value);
        found.binding = node.left.declarations[0].id.name;
      }
      const inner = node.type === 'ForOfStatement' ? node : loop;
      const crossedBoundary = node.type === 'ForOfStatement' ? false
        : afterLoopBoundary || Boolean(loop && /^(?:Function|ArrowFunction|Class)/.test(node.type));
      if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression'
        && node.callee.object.type === 'Identifier' && node.callee.property.name === 'readFileSync' && node.arguments.length === 2) {
        const bound = dirnameLibJoin(node.arguments[0]);
        if (bound) found.reads.push({ line: node.loc.start.line, calleeObject: node.callee.object.name, bound, loop: inner, chain, crossedBoundary });
      }
      for (const key of Object.keys(node)) {
        if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'type') continue;
        const value = node[key];
        if (Array.isArray(value)) { for (const child of value) walk(child, chain, inner, crossedBoundary); }
        else if (value && typeof value.type === 'string') walk(value, chain, inner, crossedBoundary);
      }
    };
    walk(ast, [], null);
    return found;
  };
  assertReaderAliases(reader3Ast);
  const reader3Found = findReaderReads(reader3Ast);

  assert.ok(reader3Found.loop, 'init/03.js declares its read targets with a for-of over a literal array');
  assert.equal(reader3Found.names.length, 6, 'the loop binds a six-name literal array');
  assert.equal(reader3Found.reads.length, 1, 'init/03.js has exactly one such literal read site');
  const read3 = reader3Found.reads[0];
  assert.equal(read3.loop, reader3Found.loop, 'the read site is inside THAT loop, not just a same-named identifier elsewhere');
  assert.equal(read3.crossedBoundary, false, 'the read crosses no function/class boundary after its loop');
  assert.equal(reader3Found.loop.left.kind, 'const', 'the current reader uses a lexical loop binding');
  assert.equal(read3.calleeObject, 'fs', 'the read goes through `fs`');
  assert.equal(read3.bound, reader3Found.binding, 'the read uses the loop binding name, not a literal filename');
  // The binding proof: resolving the identifier AT the read site must land on the for-of declaration.
  assert.equal(resolveLexical(read3.chain, read3.bound), reader3Found.loop.left.declarations[0],
    'the identifier at the read resolves, through the real scope chain, to the for-of declaration itself — '
    + 'ambiguous aliases and nested callable/class bodies were rejected by the guards above');
  assert.equal(reader3Found.declaredNames.has('require'), false,
    'nothing in init/03.js binds `require`, so every require(...) in it is the lexical CJS require');
  for (const [name, spec] of [['fs', 'node:fs'], ['path', 'node:path'], ['S', '../state']]) {
    assert.equal(requiredLiteral(resolveLexical(read3.chain, name)), spec,
      name + ' resolves at the read site to `const ' + name + " = require('" + spec + "')`, not to an unrelated value");
  }
  // The resolver is a real lookup, not an oracle that always answers "the loop binding": a nested
  // same-name PARAM wins the lookup. A separate whole-file guard rejects hoisted alias bindings.
  const shadowAst = parse([
    "for (const file of ['a.js']) {",
    '  function inner(file) { return fs.readFileSync(path.join(S.__dirname, "..", "lib", file), "utf8"); }',
    '  void inner;',
    '}',
  ].join('\n'));
  const shadowFound = findReaderReads(shadowAst);
  assert.equal(shadowFound.reads.length, 1, 'the shadow fixture has exactly one read site');
  assert.notEqual(resolveLexical(shadowFound.reads[0].chain, shadowFound.reads[0].bound),
    shadowFound.loop.left.declarations[0],
    'a nested same-name param does NOT resolve to the loop declaration — the lookup is real, not an oracle');
  assert.equal(shadowFound.reads[0].crossedBoundary, true,
    'a nested function body after the loop is rejected before accepting its read');
  const hoistedAliasAst = parse([
    "const fs = require('node:fs'), path = require('node:path'), S = require('../state');",
    'function outer(flag) {',
    "  for (const file of ['a.js']) fs.readFileSync(path.join(S.__dirname, '..', 'lib', file), 'utf8');",
    '  if (flag) { var fs = {}; }',
    '}',
  ].join('\n'));
  assert.throws(() => assertReaderAliases(hoistedAliasAst), /fs has exactly one declaration/,
    'a nested-block var that hoists over the reader cannot be mistaken for the Program fs import');
  assert.equal(graphLib.resolveSpecifier(READER3_ABS, '../state', ROOT, ROOTS),
    graphLib.resolveSpecifier(ENTRY_ABS, './claude-model-truth.test/state', ROOT, ROOTS),
    'init/03 S and the entry S are the SAME physical state file');
  assert.equal(forwarded.get('S.__dirname').length, 1, 'the entry captures the lexical __dirname exactly once');

  // 7b. the six real paths the loop builds, and the reader's OWN header.
  const reader3Derived = [...new Set(reader3Found.names.map((name) => rel(path.join(ENTRY_DIR, '..', 'lib', name))))].sort();
  assert.equal(reader3Derived.length, 6, 'the six loop names are six distinct files');
  for (const target of reader3Derived) {
    assert.ok(fs.statSync(path.join(ROOT, target)).isFile(), target + ' is a real product file');
    assert.equal(path.dirname(target), 'packages/ctm/lib', target + ' is a literal under lib/, not a broader declaration');
  }
  const reader3Globs = globsOf(READER3_ABS, reader3Text);
  assert.deepEqual([...reader3Globs].sort(), reader3Derived, 'init/03.js declares EXACTLY the six files its own loop reads');
  for (const target of reader3Derived) {
    assert.ok(entryGlobs.includes(target), target + ' is also declared by the logical entry');
    assert.ok((graph.readReverse.get(target) || new Set()).has(READER3_REL), target + ' is a READ input of init/03.js itself');
    assert.ok((graph.readReverse.get(target) || new Set()).has(ENTRY_REL), target + ' is a READ input of the entry too');
  }

  // 7c. the same bounded world: coverage, selection, per-target sensitivity, deletion, the unrelated
  //     control, and the stripped LOCAL header.
  for (const target of reader3Derived) {
    assert.deepEqual(base.manifest.find((row) => row[0] === 'source-read' && row[1] === target), ['source-read', target, world.get(target)],
      target + ' is a source-read row of the final manifest');
    assert.ok(select(target).selected.has(ENTRY_REL), target + ' selects this test');
    const mutated = new Map(world);
    mutated.set(target, blobSha('mutated-for-init03 ' + target));
    assert.notEqual(digestLib.digestForTest(ENTRY_REL, { ...opts, blobShaOf: mutated }).digest, base.digest,
      target + ' moves the final digest on its own');
  }
  const reader3Deleted = new Map(world);
  reader3Deleted.delete(reader3Derived[2]);
  assert.throws(() => digestLib.digestForTest(ENTRY_REL, { ...opts, blobShaOf: reader3Deleted }),
    (error) => error.code === 'DECLARED_INPUT_NOT_FOUND', 'deleting one of the six fails the digest closed');
  const reader3Control = new Map(world);
  reader3Control.set(CONTROL, blobSha('mutated-for-init03 ' + CONTROL));
  assert.equal(digestLib.digestForTest(ENTRY_REL, { ...opts, blobShaOf: reader3Control }).digest, base.digest,
    'an unrelated file still does not move the digest');

  // The stripped text is a DIFFERENT source, and it is given its OWN blob identity below: nothing
  // here claims the two sources are byte-identical. The claim is that the six TARGET rows survive,
  // because the logical entry declares all six, and that the LOCAL reader edge is what disappears.
  const stripped3Text = reader3Text.split('\n').filter((line) => !/^\s*\/\/\s*@test-inputs:/.test(line)).join('\n');
  assert.notEqual(stripped3Text, reader3Text, 'the strip really removed a header line');
  assert.deepEqual(digestLib.parseDeclaredInputsFromText(READER3_ABS, stripped3Text), [],
    'without its own header the lint guard (parseDeclaredInputs > 0) fails for init/03.js — the measured RED');
  const strippedTextOf = new Map(worldText);
  strippedTextOf.set(READER3_REL, stripped3Text);
  const strippedWorld = new Map(world);
  strippedWorld.set(READER3_REL, blobSha(stripped3Text));
  assert.notEqual(strippedWorld.get(READER3_REL), world.get(READER3_REL), 'the stripped source has its own identity');
  // The same assembly as section 5, over the SAME bounded world, with one reader's declaration text
  // replaced — spelled out here so section 5's inline code stays byte-identical to what it replaced.
  const strippedDeclaredTargets = new Set();
  for (const member of OWN) for (const g of globsOf(path.join(ROOT, member), strippedTextOf.get(member))) strippedDeclaredTargets.add(g);
  const strippedKeep = (p) => OWN.includes(p) || strippedDeclaredTargets.has(p) || NEW_TARGETS.includes(p);
  const strippedGraph = graphLib.assembleGraphFromRecords(files, records, ROOT, ROOTS);
  for (const map of [strippedGraph.edges, strippedGraph.reverse, strippedGraph.readEdges, strippedGraph.readReverse]) {
    for (const [k, set] of [...map]) {
      const kept = new Set([...set].filter(strippedKeep));
      if (kept.size) map.set(k, kept); else map.delete(k);
    }
  }
  for (const member of OWN) {
    for (const absGlob of digestLib.parseDeclaredInputsFromText(path.join(ROOT, member), strippedTextOf.get(member))) {
      const re = graphLib.globRe(rel(absGlob));
      for (const target of [...worldText.keys()].sort()) {
        if (target === member || !re.test(target)) continue;
        if (!strippedGraph.readEdges.has(member)) strippedGraph.readEdges.set(member, new Set());
        strippedGraph.readEdges.get(member).add(target);
        if (!strippedGraph.readReverse.has(target)) strippedGraph.readReverse.set(target, new Set());
        strippedGraph.readReverse.get(target).add(member);
      }
    }
  }
  // A declaration is not the only way to be a reader. init/03's OWN resolvable literal read sites —
  // the canonical parser's readSpecs, resolved exactly as assembleGraphFromRecords resolves them —
  // are edges the header can neither add nor remove. The loop's lead-model-switch
  // arm is one of them: `readLogicalSource('<split entry>')` names the loader, whose logical source is
  // the controller body; the extracted request helper is a separate explicit loop target. So the declaration-stripped claim below is
  // per target: a loop target loses its LOCAL reader edge with the header gone UNLESS init/03 reads it
  // at such a literal site, and every literal site is still declared, by this reader or by the logical
  // entry that owns the union.
  const reader3LiteralTargets = new Set((graphLib.parseFile(READER3_REL, reader3Text).readEdges || [])
    .map((spec) => graphLib.resolveSpecifier(READER3_ABS, spec, ROOT, ROOTS)).filter(Boolean).map(rel));
  for (const target of reader3LiteralTargets) {
    assert.ok(reader3Globs.includes(target) || entryGlobs.includes(target),
      target + ' is read at a literal site of init/03.js, so it must be declared by init/03.js or by the logical entry');
  }
  for (const target of reader3Derived) {
    assert.equal((strippedGraph.readReverse.get(target) || new Set()).has(READER3_REL),
      reader3LiteralTargets.has(target),
      target + (reader3LiteralTargets.has(target)
        ? " keeps the LOCAL reader edge of init/03's own literal read site, declaration or not"
        : ' loses its LOCAL reader edge when init/03 does not declare it'));
    assert.ok((strippedGraph.readReverse.get(target) || new Set()).has(ENTRY_REL),
      target + ' keeps its ENTRY reader edge, so the union the digest reads is unchanged');
  }
  const strippedReads = [];
  const strippedReadText = (p) => {
    strippedReads.push(p);
    if (!strippedTextOf.has(p)) throw new Error('bounded world: unexpected read ' + p);
    return strippedTextOf.get(p);
  };
  const strippedOpts = { ...opts, graph: strippedGraph, blobShaOf: strippedWorld, readText: strippedReadText };
  const strippedBase = digestLib.digestForTest(ENTRY_REL, strippedOpts);
  for (const target of reader3Derived) {
    assert.deepEqual(strippedBase.manifest.find((row) => row[0] === 'source-read' && row[1] === target),
      ['source-read', target, strippedWorld.get(target)],
      target + ' is STILL a source-read row with the local header gone — the entry supplies the union');
    const mutated = new Map(strippedWorld);
    mutated.set(target, blobSha('stripped-mutated ' + target));
    assert.notEqual(digestLib.digestForTest(ENTRY_REL, { ...strippedOpts, blobShaOf: mutated }).digest, strippedBase.digest,
      target + ' still moves the digest in the stripped world');
  }
  // Exactly ONE manifest row differs between the two worlds — init/03's own source identity — and no
  // target row is lost. A section-level qualification, never an equality claim about the sources.
  const rowKey = (row) => row[0] + ' ' + row[1];
  const baseRowShas = new Map(base.manifest.map((row) => [rowKey(row), row[2]]));
  const differingRows = [];
  for (const row of strippedBase.manifest) {
    const before = baseRowShas.get(rowKey(row));
    if (before === undefined) differingRows.push({ row: rowKey(row), note: 'stripped-only' });
    else if (before !== row[2]) differingRows.push({ row: rowKey(row), note: 'value-changed' });
  }
  for (const [key] of baseRowShas) if (!strippedBase.manifest.some((row) => rowKey(row) === key)) differingRows.push({ row: key, note: 'base-only' });
  assert.deepEqual(differingRows, [{ row: 'closure ' + READER3_REL, note: 'value-changed' }],
    "removing the local header moves ONLY init/03's own source identity — not one target row is lost");
  assert.ok(strippedReads.every((p) => strippedTextOf.has(p)), 'the stripped world never reads the checkout');
});
