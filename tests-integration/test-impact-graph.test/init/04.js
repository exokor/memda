'use strict';
const S = require('../state');
const pmkFixture = require('../parts/01-mk-fixture');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const RELEASE_AUTHORITY_CONTRACT_ID = 'create-memda-release-authorities';



test('Reach-only fallback -- undeclared reach widens its component, a declared resolves site selects by reach with no fallback, a declared argument site is exempt, and a dynamic test file self-selects without widening', () => {
  const { buildPlan } = require('../../../tools/test-plan');
  const root = pmkFixture.gitFixture({
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [] }),
    'tests/dynamic-requires.json': JSON.stringify({
      version: 1,
      sites: [
        { file: `${S.CTM_DIR}/lib/registry.js`, line: 1, kind: 'resolves', resolves: [`${S.CTM_DIR}/lib/providers/*.js`] },
        { file: `${S.CTM_DIR}/lib/cli-tool.js`, line: 0, kind: 'argument' },
        { file: `${S.CTM_DIR}/tests/declared-dynamic-caller.test.js`, line: 0, kind: 'argument' },
      ],
    }),
    [`${S.CTM_DIR}/lib/leaf.js`]: 'module.exports = 1;\n',
    [`${S.CTM_DIR}/lib/undeclared-loader.js`]: "require('./leaf.js');\nmodule.exports = require(process.env.TARGET);\n",
    [`${S.CTM_DIR}/lib/registry.js`]: "require('./leaf.js');\nmodule.exports = require(pickProvider());\n",
    [`${S.CTM_DIR}/lib/providers/a.js`]: 'module.exports = 1;\n',
    [`${S.CTM_DIR}/lib/cli-tool.js`]: "require('./leaf.js');\nmodule.exports = require(process.argv[2]);\n",
    [`${S.CTM_DIR}/tests/providers.test.js`]: "require('../lib/providers/a.js');\n",
    [`${S.CTM_DIR}/tests/registry.test.js`]: "require('../lib/registry.js');\n",
    [`${S.CTM_DIR}/tests/dynamic-caller.test.js`]: "require('node:test')('x', () => {});\nmodule.exports = require(process.env.WHATEVER);\n",
    // A TEST file whose own dynamic require site is
    // declared `kind: "argument"` (exempt from fallback, but the file still
    // self-selects) must keep self-selecting. Declaring the site removes
    // it from graph.dynamicCounts, so self-dynamic must read rawDynamicCounts
    // instead or this file would silently stop being selected.
    [`${S.CTM_DIR}/tests/declared-dynamic-caller.test.js`]: "require('node:test')('y', () => {});\nmodule.exports = require(process.argv[2]);\n",
  });

  fs.writeFileSync(path.join(root, `${S.CTM_DIR}/lib/leaf.js`), 'module.exports = 2;\n');
  let plan = buildPlan({ root, base: 'HEAD', mode: 'worktree' });

  // undeclared-loader.js genuinely depends on leaf.js (a real edge) and has an
  // undeclared dynamic site -- reachable, so it widens its OWN component only.
  assert.ok(plan.uncertainty.some((u) => u.file === `${S.CTM_DIR}/lib/undeclared-loader.js` && u.fallback === 'component' && u.component === 'ctm'));

  // registry.js's dynamic site is declared "resolves" -- a real edge to
  // providers/a.js now, so it is exempt from dynamic-dependencies uncertainty
  // even though leaf.js's change reaches it through a known static edge.
  assert.equal(plan.uncertainty.some((u) => u.file === `${S.CTM_DIR}/lib/registry.js`), false, 'a declared resolves site is a known edge, not an uncertainty entry');

  // cli-tool.js's dynamic site is declared "argument" -- exempt, no fallback.
  assert.equal(plan.uncertainty.some((u) => u.file === `${S.CTM_DIR}/lib/cli-tool.js`), false);

  // dynamic-caller.test.js is a TEST file with its own undeclared dynamic
  // site; its component (ctm) has a changed production file (leaf.js), so it
  // self-selects (disposition run, selfDynamic) WITHOUT contributing to the
  // component-wide fallback set.
  const testDisposition = plan.dispositions.find((d) => d.file === `${S.CTM_DIR}/tests/dynamic-caller.test.js`);
  assert.equal(testDisposition.disposition, 'run');
  assert.ok(testDisposition.reasons.some((r) => r.selfDynamic === true));
  assert.equal(plan.uncertainty.some((u) => u.file === `${S.CTM_DIR}/tests/dynamic-caller.test.js`), false, 'a test file with a dynamic site never contributes a component fallback');

  // The SAME self-selection holds for a test file whose dynamic site is
  // declared `kind: "argument"` -- declaring a site must not silently drop the
  // file from self-selection (graph.rawDynamicCounts, not the declaration-
  // filtered graph.dynamicCounts, drives the self-dynamic loop).
  const declaredTestDisposition = plan.dispositions.find((d) => d.file === `${S.CTM_DIR}/tests/declared-dynamic-caller.test.js`);
  assert.equal(declaredTestDisposition.disposition, 'run', 'a declared-argument test file still self-selects');
  assert.ok(declaredTestDisposition.reasons.some((r) => r.selfDynamic === true));

  // A declared resolves site's TARGET changing selects the tests that reach
  // the site's file through the declared edge, with no fallback anywhere.
  fs.writeFileSync(path.join(root, `${S.CTM_DIR}/lib/providers/a.js`), 'module.exports = 2;\n');
  plan = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  assert.ok(plan.dispositions.some((d) => d.file === `${S.CTM_DIR}/tests/providers.test.js` && d.disposition === 'run'), 'the direct requirer still runs');
  assert.ok(plan.dispositions.some((d) => d.file === `${S.CTM_DIR}/tests/registry.test.js` && d.disposition === 'run'), 'a test reaching the declared site\'s file through the declared edge also runs');
  assert.equal(plan.uncertainty.some((u) => u.file === `${S.CTM_DIR}/lib/registry.js`), false, 'still no fallback attributed to the declared site');
});

// Rule: an executable input with no graph node used to trigger
// unmapped-executable-input -> broad, widening the plan to the whole tree. A
// non-JS executable input with no graph node narrows to a component fallback
// (its own component, "root" for tools/* and other repo-root files) instead of
// a repo-wide broad fallback; the class router (tools/lib-test-gate-classes.sh)
// still guarantees every lane runs for the `infra` class independently of
// this label. A JS file with no graph node keeps the broad fallback, since
// the graph itself may be incomplete for it.
test('a changed non-JS executable input (e.g. bin/foo.sh) yields a component fallback for its own component, not a repo-wide broad fallback', () => {
  const { buildPlan } = require('../../../tools/test-plan');
  const root = pmkFixture.gitFixture({
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [] }),
    'bin/foo.sh': '#!/bin/bash\necho hi\n',
    'tests/unrelated.test.js': "require('node:test')('x', () => {});\n",
  });
  fs.writeFileSync(path.join(root, 'bin/foo.sh'), '#!/bin/bash\necho changed\n');
  const plan = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  const entry = plan.uncertainty.find((u) => u.file === 'bin/foo.sh');
  assert.ok(entry, 'bin/foo.sh must still be recorded as an unmapped executable input');
  assert.equal(entry.fallback, 'component', 'a non-JS unmapped input narrows to a component fallback');
  assert.equal(entry.component, 'root', 'tools/* and other repo-root non-JS files map to the root component');
  assert.equal(plan.uncertainty.some((u) => u.fallback === 'broad'), false, 'no repo-wide broad fallback for a non-JS unmapped input');
});

test('planner treats sanctioned CTM deflake logs as observational metadata while retaining their known reader and contract owners', () => {
  const { buildPlan } = require('../../../tools/test-plan');
  const root = pmkFixture.gitFixture({
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [
      { id: 'deflake-contract', component: 'ctm', inputs: [`${S.CTM_DIR}/tests/.deflake/*.log`], tests: [`${S.CTM_DIR}/tests/contract-owner.test.js`], lane: 'ctm', command: 'run owner' },
    ] }),
    [`${S.CTM_DIR}/tests/changed.test.js`]: "require('node:test')('changed', () => {});\n",
    [`${S.CTM_DIR}/tests/contract-owner.test.js`]: "require('node:test')('contract', () => {});\n",
    [`${S.CTM_DIR}/tests/log-reader.test.js`]: "const fs = require('node:fs');\nconst path = require('node:path');\nrequire('node:test')('reader', () => fs.readFileSync(path.join(__dirname, '.deflake', 'sanctioned.log'), 'utf8'));\n",
    [`${S.CTM_DIR}/tests/dynamic-unrelated.test.js`]: "require('node:test')('dynamic', () => {});\nmodule.exports = require(process.env.TEST_TARGET);\n",
    [`${S.CTM_DIR}/tests/sibling.test.js`]: "require('node:test')('sibling', () => {});\n",
  });
  fs.writeFileSync(path.join(root, `${S.CTM_DIR}/tests/changed.test.js`), "require('node:test')('changed', () => { /* changed */ });\n");
  fs.mkdirSync(path.join(root, `${S.CTM_DIR}/tests/.deflake`), { recursive: true });
  fs.writeFileSync(path.join(root, `${S.CTM_DIR}/tests/.deflake/sanctioned.log`), 'evidence\n');
  fs.writeFileSync(path.join(root, `${S.CTM_DIR}/tests/.deflake/second.log`), 'evidence\n');

  const plan = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  const disposition = (file) => plan.dispositions.find((entry) => entry.file === file);
  assert.equal(plan.changes.filter((change) => String(change.to || '').includes('tests/.deflake/')).length, 2, 'evidence additions remain snapshot inputs');
  assert.equal(plan.uncertainty.some((entry) => String(entry.file || '').includes('tests/.deflake/')), false, 'sanctioned logs add no unmapped-input fallback');
  assert.equal(plan.fallback, false);
  assert.equal(disposition(`${S.CTM_DIR}/tests/changed.test.js`).disposition, 'run', 'the changed test remains directly selected');
  assert.equal(disposition(`${S.CTM_DIR}/tests/log-reader.test.js`).disposition, 'run', 'a literal reader remains selected from the log input');
  assert.equal(disposition(`${S.CTM_DIR}/tests/contract-owner.test.js`).disposition, 'run', 'an explicit contract remains selected from the log input');
  assert.equal(disposition(`${S.CTM_DIR}/tests/dynamic-unrelated.test.js`).disposition, 'not-impacted', 'metadata does not become a production component for self-dynamic selection');
  assert.equal(disposition(`${S.CTM_DIR}/tests/sibling.test.js`).disposition, 'not-impacted', 'metadata does not schedule a component-wide lane');
});

test('planner treats sanctioned Memda deflake logs as observational metadata', () => {
  const { buildPlan } = require('../../../tools/test-plan');
  const root = pmkFixture.gitFixture({
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [] }),
    [`${S.AGENT_DIR}/tests/changed.test.js`]: "require('node:test')('changed', () => {});\n",
    [`${S.AGENT_DIR}/tests/dynamic-unrelated.test.js`]: "require('node:test')('dynamic', () => {});\nmodule.exports = require(process.env.TEST_TARGET);\n",
    [`${S.AGENT_DIR}/tests/sibling.test.js`]: "require('node:test')('sibling', () => {});\n",
  });
  fs.writeFileSync(path.join(root, `${S.AGENT_DIR}/tests/changed.test.js`), "require('node:test')('changed', () => { /* changed */ });\n");
  fs.mkdirSync(path.join(root, `${S.AGENT_DIR}/tests/.deflake`), { recursive: true });
  fs.writeFileSync(path.join(root, `${S.AGENT_DIR}/tests/.deflake/sanctioned.log`), 'evidence\n');

  const plan = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  const disposition = (file) => plan.dispositions.find((entry) => entry.file === file);
  assert.equal(plan.uncertainty.some((entry) => entry.file === `${S.AGENT_DIR}/tests/.deflake/sanctioned.log`), false);
  assert.equal(plan.fallback, false);
  assert.equal(disposition(`${S.AGENT_DIR}/tests/changed.test.js`).disposition, 'run');
  assert.equal(disposition(`${S.AGENT_DIR}/tests/dynamic-unrelated.test.js`).disposition, 'not-impacted');
  assert.equal(disposition(`${S.AGENT_DIR}/tests/sibling.test.js`).disposition, 'not-impacted');
});

test('planner retains fallback for non-sanctioned deflake neighbors and unknown JavaScript', () => {
  const { buildPlan } = require('../../../tools/test-plan');
  // `broad` is reserved for the four genuine unprovability producers, so an unknown
  // `.js` outside every project no longer widens the whole repository -- it resolves to its own
  // component, exactly like the non-JS unknown inputs beside it, and says so with its own reason.
  const cases = [
    [`${S.CTM_DIR}/tests/.deflake/flaky-ledger.jsonl`, 'component', 'ctm'],
    [`${S.CTM_DIR}/tests/.deflake/notes.txt`, 'component', 'ctm'],
    [`${S.CTM_DIR}/tests/.deflake/nested/evidence.log`, 'component', 'ctm'],
    ['other/evidence.js', 'component', 'root'],
  ];
  for (const [changedFile, fallback, component] of cases) {
    const root = pmkFixture.gitFixture({
      'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [] }),
      [`${S.CTM_DIR}/tests/sibling.test.js`]: "require('node:test')('sibling', () => {});\n",
      [`${S.AGENT_DIR}/tests/sibling.test.js`]: "require('node:test')('sibling', () => {});\n",
      [changedFile]: 'before\n',
    });
    fs.writeFileSync(path.join(root, changedFile), 'after\n');
    const plan = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
    const entry = plan.uncertainty.find((item) => item.file === changedFile);
    assert.ok(entry, `${changedFile} remains an unknown planner input`);
    assert.equal(entry.reason, 'unowned-path', `${changedFile} is named as an unowned path, never as repository-wide broad`);
    assert.equal(entry.fallback, fallback, `${changedFile} preserves its fallback mode`);
    assert.equal(entry.component, component, `${changedFile} preserves its component attribution`);
  }
});

// Source-text read edges: a test reading
// production source as TEXT via fs.readFileSync/readFile is invisible to a
// require-only graph, so the planner would mark such a test `not-impacted` when
// its source changed. walkRequires also
// follows readFileSync/readFile call sites, resolved by the same resolver as
// require() (`resolveSpecNode`), BUT into a SEPARATE `readEdges`/`readReverse`
// map -- a text read is a TERMINAL edge: it
// selects direct/helper-mediated readers of the changed file, but it must
// NEVER become transitively followable through what the read target itself
// requires.

test('a literal fs.readFileSync(path.join(__dirname, .., server.js)) call produces a real READ edge (not a require edge)', () => {
  const root = pmkFixture.mkFixture({
    'lib/server.js': "module.exports = 1;\n",
    'tests/reads-server.test.js':
      "const fs = require('node:fs');\n" +
      "const path = require('node:path');\n" +
      "const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'server.js'), 'utf8');\n" +
      "module.exports = source;\n",
  });
  const graph = S.buildGraph(root, { roots: ['lib', 'tests'] });
  assert.equal(graph.edges.get('tests/reads-server.test.js').has('lib/server.js'), false, 'a text read must NOT be a require edge');
  assert.ok(graph.readEdges.get('tests/reads-server.test.js').has('lib/server.js'), 'the text read must be a real readEdges entry');
  assert.ok(graph.readReverse.get('lib/server.js').has('tests/reads-server.test.js'), 'and a real readReverse entry back');
  const { selected } = S.selectTests(graph, ['lib/server.js'], { tests: ['tests/reads-server.test.js'] });
  assert.ok(selected.has('tests/reads-server.test.js'), 'the reading test must be selected when the read target changes');
});

test('a const bound to path.join(__dirname, ..) resolves a later readFileSync(path.join(ROOT, .. )) call, including to a non-JS target', () => {
  const root = pmkFixture.mkFixture({
    'public/index.html': '<html></html>',
    'tests/reads-html.test.js':
      "const fs = require('node:fs');\n" +
      "const path = require('node:path');\n" +
      "const ROOT = path.join(__dirname, '..');\n" +
      "const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');\n" +
      "module.exports = html;\n",
  });
  const graph = S.buildGraph(root, { roots: ['public', 'tests'] });
  assert.ok(graph.readEdges.get('tests/reads-html.test.js').has('public/index.html'), 'ROOT-relative readFileSync must resolve to the .html target');
  const { selected, unmapped } = S.selectTests(graph, ['public/index.html'], { tests: ['tests/reads-html.test.js'] });
  assert.deepEqual(unmapped, []);
  assert.ok(selected.has('tests/reads-html.test.js'), 'reverse reach from the changed .html file must select the reading test');
});

test('a const bound to a full literal path.join(__dirname, .. ) spec resolves when passed directly to readFileSync', () => {
  const root = pmkFixture.mkFixture({
    'lib/session-create/response.js': "module.exports = 1;\n",
    'tests/reads-response.test.js':
      "const fs = require('node:fs');\n" +
      "const path = require('node:path');\n" +
      "const RESPONSE = path.join(__dirname, '..', 'lib', 'session-create', 'response.js');\n" +
      "const source = fs.readFileSync(RESPONSE, 'utf8');\n" +
      "module.exports = source;\n",
  });
  const graph = S.buildGraph(root, { roots: ['lib', 'tests'] });
  assert.ok(graph.readEdges.get('tests/reads-response.test.js').has('lib/session-create/response.js'));
  const { selected } = S.selectTests(graph, ['lib/session-create/response.js'], { tests: ['tests/reads-response.test.js'] });
  assert.ok(selected.has('tests/reads-response.test.js'));
});

test('an unresolvable fs.readFileSync(someVar) argument adds no edge and does not increment dynamicCount', () => {
  const root = pmkFixture.mkFixture({
    'tests/reads-computed.test.js':
      "const fs = require('node:fs');\n" +
      "const path = require('node:path');\n" +
      "const name = process.argv[2] || 'fixture.txt';\n" +
      "const source = fs.readFileSync(path.join(__dirname, name), 'utf8');\n" +
      "module.exports = source;\n",
  });
  const graph = S.buildGraph(root, { roots: ['tests'] });
  assert.equal(graph.edges.get('tests/reads-computed.test.js').size, 0, 'an unresolvable read must add no require edge');
  assert.equal(graph.readEdges.has('tests/reads-computed.test.js'), false, 'an unresolvable read must add no readEdges entry either');
  assert.equal(graph.dynamicCounts.has('tests/reads-computed.test.js'), false, 'an unresolvable read must NOT widen dynamicCount -- it is not a dependency, dynamic or otherwise');
});

test('a helper-mediated literal readFileSync (test requires helper, helper reads source literally) makes the test transitively reachable', () => {
  const root = pmkFixture.mkFixture({
    'lib/response.js': "module.exports = 1;\n",
    'tests/helpers/source-helper.js':
      "const fs = require('node:fs');\n" +
      "const path = require('node:path');\n" +
      "function readResponse() { return fs.readFileSync(path.join(__dirname, '..', '..', 'lib', 'response.js'), 'utf8'); }\n" +
      "module.exports = { readResponse };\n",
    'tests/uses-helper.test.js': "const { readResponse } = require('./helpers/source-helper');\nreadResponse();\n",
  });
  const graph = S.buildGraph(root, { roots: ['lib', 'tests'] });
  assert.ok(graph.readEdges.get('tests/helpers/source-helper.js').has('lib/response.js'));
  const { selected } = S.selectTests(graph, ['lib/response.js'], { tests: ['tests/uses-helper.test.js'] });
  assert.ok(selected.has('tests/uses-helper.test.js'), 'the test must reach lib/response.js: BFS seeds on the helper (a direct reader of response.js) then follows the existing require-reverse edge from helper to test');
});

test('a destructured `readFileSync` and `fs.promises.readFile`-style callee are both recognised as read edges', () => {
  const root = pmkFixture.mkFixture({
    'lib/a.js': "module.exports = 1;\n",
    'lib/b.js': "module.exports = 2;\n",
    'tests/destructured.test.js':
      "const { readFileSync } = require('node:fs');\n" +
      "const path = require('node:path');\n" +
      "readFileSync(path.join(__dirname, '..', 'lib', 'a.js'), 'utf8');\n",
    'tests/promises-style.test.js':
      "const fs = require('node:fs');\n" +
      "const path = require('node:path');\n" +
      "fs.promises.readFile(path.join(__dirname, '..', 'lib', 'b.js'), 'utf8');\n",
  });
  const graph = S.buildGraph(root, { roots: ['lib', 'tests'] });
  assert.ok(graph.readEdges.get('tests/destructured.test.js').has('lib/a.js'));
  assert.ok(graph.readEdges.get('tests/promises-style.test.js').has('lib/b.js'));
});

test('GRAPH_ALGORITHM_VERSION was bumped so a pre-existing cache record reparses and picks up read edges', () => {
  const { GRAPH_ALGORITHM_VERSION } = require('../../../tools/test-impact-graph');
  assert.ok(GRAPH_ALGORITHM_VERSION >= 9, `expected GRAPH_ALGORITHM_VERSION >= 9 (was ${GRAPH_ALGORITHM_VERSION})`);
});

// Required tests (a)-(d): a text read is a
// terminal edge, not transitive through the read target's own requires.
test('(a) changing the read target itself selects its text-reader', () => {
  const root = pmkFixture.mkFixture({
    'lib/server.js': "const x = require('./x.js');\nmodule.exports = x;\n",
    'lib/x.js': "module.exports = 1;\n",
    'tests/reads-server.test.js':
      "const fs = require('node:fs');\n" +
      "const path = require('node:path');\n" +
      "fs.readFileSync(path.join(__dirname, '..', 'lib', 'server.js'), 'utf8');\n",
  });
  const graph = S.buildGraph(root, { roots: ['lib', 'tests'] });
  const { selected } = S.selectTests(graph, ['lib/server.js'], { tests: ['tests/reads-server.test.js'] });
  assert.ok(selected.has('tests/reads-server.test.js'), 'changing server.js itself must select its text-reader');
});

test('(b) changing a file the read target REQUIRES does not select the text-reader (unless it separately requires it)', () => {
  const root = pmkFixture.mkFixture({
    'lib/server.js': "const x = require('./x.js');\nmodule.exports = x;\n",
    'lib/x.js': "module.exports = 1;\n",
    'tests/reads-server.test.js':
      "const fs = require('node:fs');\n" +
      "const path = require('node:path');\n" +
      "fs.readFileSync(path.join(__dirname, '..', 'lib', 'server.js'), 'utf8');\n",
  });
  const graph = S.buildGraph(root, { roots: ['lib', 'tests'] });
  // Sanity: the require edge server.js -> x.js DOES exist (unchanged by this fix),
  // otherwise this test would pass for the wrong reason.
  assert.ok(graph.edges.get('lib/server.js').has('lib/x.js'));
  const { selected } = S.selectTests(graph, ['lib/x.js'], { tests: ['tests/reads-server.test.js'] });
  assert.equal(selected.has('tests/reads-server.test.js'), false, 'changing x.js (something server.js requires) must NOT select a test that only reads server.js as text -- the read is terminal, not transitive through server.js\'s own requires');
});

test('(c) helper-mediated case: test requires helper, helper reads response.js as text, changing response.js selects the test', () => {
  const root = pmkFixture.mkFixture({
    'lib/session-create/response.js': "module.exports = 1;\n",
    'tests/helpers/session-create-source.js':
      "const fs = require('node:fs');\n" +
      "const path = require('node:path');\n" +
      "function readResponse() { return fs.readFileSync(path.join(__dirname, '..', '..', 'lib', 'session-create', 'response.js'), 'utf8'); }\n" +
      "module.exports = { readResponse };\n",
    'tests/agent-web-kernel-lifecycle-wiring.test.js':
      "const { readResponse } = require('./helpers/session-create-source');\nreadResponse();\n",
  });
  const graph = S.buildGraph(root, { roots: ['lib', 'tests'] });
  const { selected, byReason } = S.selectTests(graph, ['lib/session-create/response.js'], { tests: ['tests/agent-web-kernel-lifecycle-wiring.test.js'] });
  assert.ok(selected.has('tests/agent-web-kernel-lifecycle-wiring.test.js'), 'the test must be selected: BFS seeds on the helper (direct reader), then the existing require-reverse edge from helper to test');
  const reason = byReason.get('tests/agent-web-kernel-lifecycle-wiring.test.js');
  assert.equal(reason.via, 'lib/session-create/response.js');
  assert.ok(reason.depth >= 1, 'reached one hop past the direct-read seed, via the ordinary require chain');
});

test('(d) a reader of a file reached only via BFS (not the originally changed file) is never added', () => {
  // server.js requires x.js; x.js is read as text by a SEPARATE test. Changing
  // server.js reaches x.js via the ordinary require-reverse BFS -- but x.js's
  // OWN text-readers must not be pulled in just because x.js was reached
  // transitively; readReverse is consulted ONLY for the originally changed file.
  const root = pmkFixture.mkFixture({
    'lib/server.js': "const x = require('./x.js');\nmodule.exports = x;\n",
    'lib/x.js': "module.exports = 1;\n",
    'tests/reads-x-as-text.test.js':
      "const fs = require('node:fs');\n" +
      "const path = require('node:path');\n" +
      "fs.readFileSync(path.join(__dirname, '..', 'lib', 'x.js'), 'utf8');\n",
    'tests/requires-server.test.js': "require('../lib/server.js');\n",
  });
  const graph = S.buildGraph(root, { roots: ['lib', 'tests'] });
  const tests = ['tests/reads-x-as-text.test.js', 'tests/requires-server.test.js'];
  // Changing x.js directly DOES select its own text-reader (case a).
  const direct = S.selectTests(graph, ['lib/x.js'], { tests });
  assert.ok(direct.selected.has('tests/reads-x-as-text.test.js'));
  // Changing server.js reaches x.js only as a BFS byproduct (server.js requires
  // x.js) -- x.js's text-reader must NOT be added, only server.js's own
  // require-reverse dependents (requires-server.test.js).
  const viaServer = S.selectTests(graph, ['lib/server.js'], { tests });
  assert.ok(viaServer.selected.has('tests/requires-server.test.js'), 'the real require-reverse dependent of server.js is still selected');
  assert.equal(viaServer.selected.has('tests/reads-x-as-text.test.js'), false, 'a reader of x.js must not be added just because x.js was reached transitively from server.js during the BFS');
});

// Declared @test-inputs edges.
// packages/ctm/bin/dashboard-client-source.js reads its product files
// through a path no static resolver can see (the read base is a parameter), so
// the graph could not tell that a runtime-*.js change touches the tests
// that transitively require it. The header it already carries is the missing
// edge -- and it must behave exactly like a statically resolved text read:
// terminal, and never silent when it matches nothing.
test('(v13) a declared @test-inputs header is a terminal READ edge that selects the requiring test', () => {
  const root = pmkFixture.mkFixture({
    'public/x.js': "const dep = require('./dep.js');\nmodule.exports = dep;\n",
    'public/dep.js': 'module.exports = 1;\n',
    'tests/helper.js': '// @test-inputs: ../public/x.js\nmodule.exports = 1;\n',
    'tests/a.test.js': "require('./helper.js');\n",
    'tests/reads-helper.test.js':
      "const fs = require('node:fs');\n" +
      "const path = require('node:path');\n" +
      "fs.readFileSync(path.join(__dirname, 'helper.js'), 'utf8');\n",
  });
  const graph = S.buildGraph(root, { roots: ['public', 'tests'] });
  assert.equal(graph.edges.get('tests/helper.js').has('public/x.js'), false, 'a declaration must NOT become a require edge');
  assert.ok(graph.readEdges.get('tests/helper.js').has('public/x.js'), 'the declaration must be a real readEdges entry');
  assert.ok(graph.readReverse.get('public/x.js').has('tests/helper.js'), 'and a real readReverse entry back');
  assert.equal(graph.scanErrors.size, 0);

  const { selected, byReason } = S.selectTests(graph, ['public/x.js'], { tests: ['tests/a.test.js', 'tests/reads-helper.test.js'] });
  assert.ok(selected.has('tests/a.test.js'), 'the declaring helper is seeded, then the ordinary require-reverse BFS reaches the test that requires it');
  assert.deepEqual(byReason.get('tests/a.test.js'), { via: 'public/x.js', depth: 1 });
  assert.equal(selected.has('tests/reads-helper.test.js'), false, 'a TEXT reader of the declaring helper is not reached: the declared edge is a read edge, and readReverse is consulted only for the originally changed file');

  // Terminality: changing something the DECLARED TARGET requires must not
  // pull the declaration in -- exactly like a statically resolved text read.
  const viaDep = S.selectTests(graph, ['public/dep.js'], { tests: ['tests/a.test.js'] });
  assert.equal(viaDep.selected.has('tests/a.test.js'), false, 'the declaration is terminal: public/x.js requires public/dep.js, so a dep.js change must not select the helper\'s dependents');
});

test('(v13) declared globs expand against the tracked universe (wildcards and a hidden TRACKED file) and a stale glob is reported', () => {
  // A Git fixture: the expansion prefers Git's index (its own tracked universe,
  // so a hidden TRACKED path such as .node-version is a legitimate match) over
  // the parse-oriented directory walker, which skips dot-paths.
  const root = pmkFixture.gitFixture({
    '.node-version': '25.2.1\n',
    'public/a.js': 'module.exports = 1;\n',
    'public/b.js': 'module.exports = 2;\n',
    'public/c.txt': 'not js\n',
    'tests/helper.js': '// @test-inputs: ../public/*.js ../.node-version\nmodule.exports = 1;\n',
    'tests/a.test.js': "require('./helper.js');\n",
  });
  const graph = S.buildGraph(root, { roots: ['public', 'tests'] });
  assert.deepEqual([...graph.readEdges.get('tests/helper.js')].sort(), ['.node-version', 'public/a.js', 'public/b.js']);
  assert.equal(graph.scanErrors.size, 0, 'every declaration here matches');
  for (const target of ['.node-version', 'public/a.js', 'public/b.js']) {
    assert.ok(graph.readReverse.get(target).has('tests/helper.js'), target);
  }
  const { selected } = S.selectTests(graph, ['public/b.js'], { tests: ['tests/a.test.js'] });
  assert.ok(selected.has('tests/a.test.js'));

  // A declaration that matches nothing is never silent.
  const stale = S.buildGraph(pmkFixture.mkFixture({
    'public/a.js': 'module.exports = 1;\n',
    'tests/helper.js': '// @test-inputs: ../public/missing/*.js\nmodule.exports = 1;\n',
    'tests/a.test.js': "require('./helper.js');\n",
  }), { roots: ['public', 'tests'] });
  assert.equal(stale.scanErrors.get('tests/helper.js'), 'declared input not found: public/missing/*.js');
  assert.equal(stale.readEdges.has('tests/helper.js'), false, 'an unmatched declaration adds no edge at all');
});

test('(v13) GRAPH_ALGORITHM_VERSION is 15 (v13 + the split-file seam + the logical read), a v12 cache is rebuilt, and the cache-hit path still expands declarations', () => {
  const root = pmkFixture.gitFixture({
    'public/x.js': 'module.exports = 1;\n',
    'tests/helper.js': '// @test-inputs: ../public/x.js\nmodule.exports = 1;\n',
    'tests/a.test.js': "require('./helper.js');\n",
  });
  const cachePath = path.join(S.tempRoot, `impact-graph-v12-declared-${process.pid}-${Date.now()}.json`);
  fs.writeFileSync(cachePath, JSON.stringify({
    algorithmVersion: 12,
    records: { 'tests/helper.js': { blobSha: 'stale', contentBlobSha: 'stale', specs: [], readSpecs: [], execSpecs: [], declaredInputGlobs: [], dynamicCount: 0, scanError: null } },
  }));
  const cold = S.loadOrBuildGraph(root, { roots: ['public', 'tests'], cachePath });
  assert.equal(cold.fromCache, 0, 'a v12 cache must not be reused under v13');
  assert.equal(cold.reparsed, 3);
  assert.deepEqual([...(cold.graph.readEdges.get('tests/helper.js') || [])], ['public/x.js']);

  const warm = S.loadOrBuildGraph(root, { roots: ['public', 'tests'], cachePath });
  assert.equal(warm.cacheHit, true, 'the v13 cache written above is reused');
  assert.deepEqual([...(warm.graph.readEdges.get('tests/helper.js') || [])], ['public/x.js'], 'a cache-HIT record expands its declaration exactly like a fresh parse');
  fs.rmSync(cachePath, { force: true });
});

// The declaration that exists in THIS tree, pinned against the
// real repository. packages/ctm/bin/dashboard-client-source.js declares
// ../public/js/terminal/runtime-*.js; a runtime-01.js change must select
// dims-reassert-capitulation.test.js.
test('(v13) real tree: a runtime-01.js change selects dims-reassert-capitulation.test.js and no declaration is stale', () => {
  const { inventory } = require('../../../tools/test-plan');
  const repoRoot = path.resolve(S.__dirname, '..');
  const roots = [...S.DEFAULT_ROOTS, 'tests', 'tests-integration', 'storage', S.INSTALLER_DIR];
  const { graph } = S.loadOrBuildGraph(repoRoot, { roots });
  const changed = `${S.CTM_DIR}/public/js/terminal/runtime-01.js`;
  const declaring = `${S.CTM_DIR}/bin/dashboard-client-source.js`;
  assert.ok(graph.readReverse.get(changed)?.has(declaring), 'the runtime-*.js declaration is a readReverse edge from the real declaring file');

  const result = S.selectTests(graph, [changed], { tests: inventory(repoRoot) });
  const pin = `${S.CTM_DIR}/tests/dims-reassert-capitulation.test.js`;
  assert.ok(result.selected.has(pin), `${pin} must be selected by a runtime-01.js change`);
  assert.equal(result.byReason.get(pin).via, changed, '... reached from the changed declared input, not by accident');
  assert.ok(result.byReason.get(pin).depth >= 1, '... one require-reverse hop past the declaring file at least');
  const ctmSelected = [...result.selected].filter((file) => file.startsWith(`${S.CTM_DIR}/`));
  assert.ok(ctmSelected.length >= 100, `a runtime-*.js change selects the dashboard-client-source.js consumers (saw ${ctmSelected.length})`);

  // Every @test-inputs declaration in this tree matches at least one
  // tracked path -- a stale one is reported, never silently ignored. One
  // declaration may be a destination-owned hand edit rather than a tools-derived
  // one, leaving a token stale in this tree; this filter drops exactly that
  // one (declaring file, error) pair. A real stale declaration anywhere else
  // still fails loudly.
  const KNOWN_DESTINATION_OWNED_STALE_DECLARATION = new Map([
    [`${S.CTM_DIR}/bin/dashboard-client-source.js`, `declared input not found: ${S.CTM_DIR}/public/js/dashboard/**`],
  ]);
  assert.deepEqual(
    [...graph.scanErrors]
      .filter(([, error]) => /declared input not found/.test(error))
      .filter(([file, error]) => KNOWN_DESTINATION_OWNED_STALE_DECLARATION.get(file) !== error),
    [],
    'no declaration in the tree is stale (except the documented destination-owned exemption above)',
  );
});

// An export e2e reaches the migrator only INDIRECTLY (it spawns the export tool and then runs the
// EXPORTED packages/installer/bin/create-memda.js from a temp dir), so no static require/read/exec
// edge reaches packages/installer/lib/migrate/* -- its `// @test-inputs:` header is the missing edge.
// This pins the REAL header of the REAL file (never a fixture copy), so deleting or weakening it
// fails here, and asserts the declaration stays NARROW (an installer file the header does not name
// must not select the test).
test('(migrate-export-e2e) an packages/installer/lib/migrate change selects the cross-brand export e2e through its real @test-inputs header', (t) => {
  const repoRoot = path.resolve(S.__dirname, '..');
  // A tree may not carry this test or its migrator spelling; when it does not, there is
  // nothing to pin -- say so, never pass silently.
  const e2e = 'tests-integration/migrate-export-e2e.test.js';
  if (!fs.existsSync(path.join(repoRoot, e2e))) return t.skip(`${e2e} is not carried by this tree`);
  // The migrator is the layout's `installer` PROJECT ('installer' in tools, 'packages/installer' in
  // the OSS export) -- NOT S.INSTALLER_DIR, which is the sibling create-memda package. Read the
  // directory from the ONE layout table (tools/lib-repo-layout.js), never a literal.
  const installerDir = S.fixtureProjectDirs.installer;
  const roots = [...S.DEFAULT_ROOTS, 'tests', 'tests-integration', 'storage', installerDir];
  const { graph } = S.loadOrBuildGraph(repoRoot, { roots });
  const migratorLib = `${installerDir}/lib/migrate`;
  // A migrator file INSIDE packages/installer/lib/migrate/** and one more: a static require/read edge
  // never reaches either from this test.
  const declared = [`${migratorLib}/fs-writable.js`, `${migratorLib}/files.js`];
  // ... plus the exported entry's own directory (packages/installer/bin/**), renamed create-memda.js ->
  // create-memda.js by the export whose output this test runs.
  const declaredEntry = `${installerDir}/bin/create-memda.js`;
  for (const changed of [...declared, declaredEntry]) {
    assert.ok(fs.existsSync(path.join(repoRoot, changed)), `${changed} must be carried by this checkout`);
    assert.ok(graph.readReverse.get(changed)?.has(e2e), `the @test-inputs header must make ${changed} a readReverse edge back to ${e2e}`);
    const { selected, byReason } = S.selectTests(graph, [changed], { tests: [e2e] });
    assert.ok(selected.has(e2e), `a ${changed} change must select ${e2e}`);
    assert.equal(byReason.get(e2e).via, changed, '... reached from the changed migrator file, not by accident');
    assert.equal(byReason.get(e2e).read, true, '... as a declared READ edge');
  }
  // NARROW: an packages/installer/lib file the header deliberately does NOT name must not select the test --
  // this is what fails if the declaration widens to all of packages/installer/**.
  const outside = `${installerDir}/lib/brand.js`;
  assert.ok(fs.existsSync(path.join(repoRoot, outside)), `${outside} must be carried by this checkout`);
  assert.equal(S.selectTests(graph, [outside], { tests: [e2e] }).selected.has(e2e), false,
    `a ${outside} change must NOT select ${e2e}: the declaration must stay narrower than packages/installer/**`);
});

// The installer payload's release-authority contract module and its
// schema have no inbound test edges, and the payload's data-only helpers are inert controls the
// graph parses but nothing requires. These synthetic Git worlds omit incidental imports from the
// real checkout, proving that the declarations themselves select every owner of each input.
// Every input and every owner this contract names stays in tools, so the contract lives in a
// companion declaration file and the public file declares the other authorities only. This test
// file is itself exported, so the declaration is READ FROM the companion: neither its inputs nor
// its owners are ever spelled here, and every statement below is made about whatever that
// declaration carries.
// expected: a tree that carries no companion declares the release authorities nowhere

S.releaseContractsOf = (rel) => { try { return JSON.parse(fs.readFileSync(path.join(S.__dirname, '..', rel), 'utf8')).contracts; } catch { return []; } };
S.RELEASE_AUTHORITY_PUBLIC_DECLARATIONS = S.releaseContractsOf('tests/test-contracts.json');
S.RELEASE_AUTHORITY_COMPANION_DECLARATIONS = S.releaseContractsOf('tests/test-contracts.personal.json');
S.declaredReleaseAuthority = (declarations) => declarations.find((contract) => contract.id === RELEASE_AUTHORITY_CONTRACT_ID);
S.RELEASE_AUTHORITY_CONTRACT = S.declaredReleaseAuthority([...S.RELEASE_AUTHORITY_PUBLIC_DECLARATIONS, ...S.RELEASE_AUTHORITY_COMPANION_DECLARATIONS]);
S.RELEASE_AUTHORITY_INPUTS = S.RELEASE_AUTHORITY_CONTRACT ? [...S.RELEASE_AUTHORITY_CONTRACT.inputs] : [];
S.RELEASE_AUTHORITY_OWNERS = S.RELEASE_AUTHORITY_CONTRACT ? [...S.RELEASE_AUTHORITY_CONTRACT.tests] : [];
S.RELEASE_AUTHORITY_PLANNER_ROOTS = [...S.DEFAULT_ROOTS, 'tests', 'tests-integration', 'storage', S.INSTALLER_DIR];

test('declared create-memda release authorities select their four exact owners for every declared input, and nothing without the declaration', (t) => {
  const { buildPlan, loadContracts } = require('../../../tools/test-plan');
  const publicText = fs.readFileSync(path.join(S.__dirname, '..', 'tests', 'test-contracts.json'), 'utf8');
  // The public file declares no release authority and references none: what a file names must travel
  // with it, and this one names nothing here. Without the companion the owner paths have no source, so
  // this is the strongest statement this tree can make -- the companion-side checks below need them.
  assert.equal(S.declaredReleaseAuthority(S.RELEASE_AUTHORITY_PUBLIC_DECLARATIONS), undefined,
    `tests/test-contracts.json must not declare ${RELEASE_AUTHORITY_CONTRACT_ID}: all four owners stay in tools`);
  assert.equal(publicText.includes(RELEASE_AUTHORITY_CONTRACT_ID), false, 'the public file must not reference this contract');
  if (!S.RELEASE_AUTHORITY_CONTRACT) return;
  const declaration = S.RELEASE_AUTHORITY_CONTRACT;
  assert.equal(S.RELEASE_AUTHORITY_COMPANION_DECLARATIONS.includes(declaration), true, 'the companion declares the release authorities');
  assert.equal(declaration.component, 'release-contracts');
  assert.equal(declaration.lane, 'root');
  assert.equal(Object.hasOwn(declaration, 'repairCoverage'), false, 'the release authorities are a declared owner, never a repair exemption');
  // The declaration travels whole and the inputs are read from it, so pin what a reader still can:
  // each one is listed once, and each one is really carried by this checkout -- a typo or a dropped
  // entry must read as a stale declaration, never as a silent pass.
  assert.equal(new Set(S.RELEASE_AUTHORITY_INPUTS).size, S.RELEASE_AUTHORITY_INPUTS.length, 'no declared input is listed twice');
  for (const input of S.RELEASE_AUTHORITY_INPUTS) assert.ok(fs.existsSync(path.join(S.__dirname, '..', input)), `declared input ${input} is carried by this checkout`);
  assert.deepEqual(declaration.tests, S.RELEASE_AUTHORITY_OWNERS, 'the companion declares the original four owners');
  assert.equal(declaration.command, `node tools/with-test-slots.js --phase release-authorities -- node --test ${S.RELEASE_AUTHORITY_OWNERS.join(' ')}`);
  for (const owner of S.RELEASE_AUTHORITY_OWNERS) assert.equal(publicText.includes(owner), false, `${owner} stays in tools and must not be named by the exported declaration`);
  // One id, one declaration: a contract declared by both files is a hard error, never a silent merge.
  const duplicateRoot = pmkFixture.mkFixture({ 'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [declaration] }), 'tests/test-contracts.personal.json': JSON.stringify({ version: 1, contracts: [declaration] }) });
  t.after(() => fs.rmSync(duplicateRoot, { recursive: true, force: true }));
  assert.throws(() => loadContracts(duplicateRoot), /duplicate test contract create-memda-release-authorities/);

  // The relocated owner's tier is asserted against the RUNNER's own lib-test-env (the module the
  // real per-file `--test-timeout` derivation uses), never a source-text pin or copied constant:
  // the owner really spawns child processes, so `tests-integration/` -- not the unit default its
  // old directory took -- is the tier both runners must derive for it. It is the owner outside
  // the two root test directories, derived from the declaration rather than pinned here.
  const relocatedOwner = S.RELEASE_AUTHORITY_OWNERS.find((owner) => !owner.startsWith('tests'));
  assert.equal(S.tierForFile(relocatedOwner), 'integration');
  // At least the integration budget, never the unit default: a measured per-file row in
  // lib-test-env (PER_FILE_TIMEOUT_MS) may raise it above the tier, never below.
  const ownerTimeoutMs = S.fileTimeoutMsFor(relocatedOwner);
  assert.ok(ownerTimeoutMs >= S.fileTimeoutMsFor('tests-integration/reference.test.js'),
    `${relocatedOwner} gets at least the integration timeout (got ${ownerTimeoutMs})`);

  const inert = (label) => `// inert ${label} fixture: the graph parses it, nothing executes it.\nmodule.exports = 1;\n`;
  const sentinel = 'tests/release-authority-unrelated-sentinel.test.js';
  // The declared inputs are the only paths this world spells, and they are
  // read from the declaration rather than written here. Every one of them is INERT on purpose --
  // a data-only helper nothing requires, or a JSON the graph never parses -- so only the
  // declarations can select them. The ONE exception is the contract schema: its sibling module
  // mirrors it with a bare require, the graph's only inbound edge for it (an orphan JSON is
  // otherwise invisible to the graph), and no test reaches that module either.
  const mirroredSchema = (input) => /schema\.json$/.test(input);
  const mirrorModuleOf = (input) => S.RELEASE_AUTHORITY_INPUTS
    .find((candidate) => candidate.endsWith('.js') && path.posix.dirname(candidate) === path.posix.dirname(input));
  const files = Object.fromEntries([
    ...S.RELEASE_AUTHORITY_INPUTS.map((input) => [input, input.endsWith('.json') ? '{}\n' : inert('declared release-authority input')]),
    [sentinel, inert('unrelated sentinel')],
    ...S.RELEASE_AUTHORITY_OWNERS.map((file) => [file, inert(file)]),
  ]);
  for (const input of S.RELEASE_AUTHORITY_INPUTS) {
    if (mirroredSchema(input) && mirrorModuleOf(input)) files[mirrorModuleOf(input)] = `module.exports = require('./${path.posix.basename(input)}');\n`;
  }
  const contractsFile = (contracts) => JSON.stringify({ version: 1, contracts });
  // The declarations this checkout has: the public file carries no release authority, the
  // companion carries it whole. The control world carries neither.
  const emptyContracts = { 'tests/test-contracts.json': contractsFile([]), 'tests/test-contracts.personal.json': contractsFile([]) };
  const worlds = [
    { declared: true, root: pmkFixture.gitFixture({ ...files, ...emptyContracts, 'tests/test-contracts.personal.json': contractsFile([declaration]) }) },
    { declared: false, root: pmkFixture.gitFixture({ ...files, ...emptyContracts }) },
  ];
  for (const world of worlds) world.cachePath = S.defaultCachePath(world.root, S.RELEASE_AUTHORITY_PLANNER_ROOTS);
  t.after(() => {
    for (const world of worlds) {
      fs.rmSync(world.root, { recursive: true, force: true });
      fs.rmSync(world.cachePath, { force: true });
    }
  });
  const [ownedWorld, controlWorld] = worlds;
  // A plan per declared input per world would re-run the planner's inventory many times, so
  // one plan carrying every declared input at once is used instead. Every reason records its own
  // file, so this proves the mapping exhaustively.
  const planWithEveryInputChanged = (world) => {
    for (const input of S.RELEASE_AUTHORITY_INPUTS) {
      fs.writeFileSync(path.join(world.root, input), `${files[input]}${input.endsWith('.json') ? ' \n' : '// release authority mirror edit\n'}`);
    }
    try { return buildPlan({ root: world.root, base: 'HEAD', mode: 'worktree' }); }
    finally { for (const input of S.RELEASE_AUTHORITY_INPUTS) fs.writeFileSync(path.join(world.root, input), files[input]); }
  };
  // The companion is the only declaration that names these owners, so every owner's reason records it.
  const expectedDeclaredReasons = [...S.RELEASE_AUTHORITY_INPUTS].sort()
    .map((input) => `${RELEASE_AUTHORITY_CONTRACT_ID}|${input}`);

  const owned = planWithEveryInputChanged(ownedWorld);
  assert.deepEqual(owned.changes.map((change) => change.to).sort(), [...S.RELEASE_AUTHORITY_INPUTS].sort(), 'every declared input changed');
  assert.deepEqual(
    owned.dispositions.filter((row) => row.disposition === 'run').map((row) => row.file).sort(),
    [...S.RELEASE_AUTHORITY_OWNERS].sort(),
    'the merged declarations select exactly their declared owners, nothing else',
  );
  for (const owner of S.RELEASE_AUTHORITY_OWNERS) {
    assert.deepEqual(owned.dispositions.find((row) => row.file === owner).reasons
      .map((reason) => `${reason?.manifest}|${reason?.via}`).sort(), expectedDeclaredReasons,
      `${owner} must carry the declaration reason for every declared input and nothing else`);
  }
  assert.equal(owned.dispositions.find((row) => row.file === sentinel).disposition, 'not-impacted', 'a declared input must not select the unrelated sentinel');
  assert.deepEqual(owned.uncertainty, [], 'declared inputs carry no planner uncertainty');
  assert.equal(owned.fallback, false, 'declared inputs never fall back');
  assert.equal(owned.selectedByProject['create-memda'], 1, 'the declared inputs run the package\'s surface guard; payload execution belongs to integration');

  {
    // Without the declarations the in-graph mirrors silently select nothing at all, while every
    // declared input the graph has no node for widens its OWN component's lane -- a JSON nothing
    // requires falls back to its component, and an executable nothing reaches (no require, no read,
    // no exec edge) does the same. Both classes are derived from the declaration and from the
    // planner's own predicates, never from a path written here. This control asserts the owner rows
    // and the real fallback, never zero uncertainty.
    const plan = planWithEveryInputChanged(controlWorld);
    assert.deepEqual(plan.changes.map((change) => change.to).sort(), [...S.RELEASE_AUTHORITY_INPUTS].sort(), 'every declared input changed');
    // An unmapped declared input now resolves to one of THREE named states, and this world
    // reaches all three. An executable-shaped path with no inbound edge stays `executable-unreached`
    // (unchanged). A `.js` the graph PARSED but nothing requires -- every inert input here, and every
    // mirror module, since only the schema JSONs are required by anything -- is the `zeroInbound`
    // state, which used to produce no row at all. Everything else (a JSON with no graph node) resolves
    // through the declared ownership table and, with no declaration in this control world, names
    // its own component. The schema JSONs are the one class with no row: their sibling module requires
    // them, so they are not unowned.
    const expectedUncertainty = new Map(S.RELEASE_AUTHORITY_INPUTS.map((input) => [input,
      S.isExecutablePath(input) ? { reason: 'executable-unreached', component: S.componentFor(input) }
        : mirroredSchema(input) ? null
          : /\.(?:c|m)?js$/.test(input) ? { reason: 'zeroInbound', component: S.componentFor(input) }
            : { reason: 'unowned-path', component: S.componentFor(input) }]));
    assert.deepEqual(plan.uncertainty.map((entry) => entry.file).sort(),
      [...expectedUncertainty].filter(([, value]) => value).map(([file]) => file).sort(),
      'every unmapped declared input falls back, and nothing else does');
    for (const entry of plan.uncertainty) {
      assert.deepEqual(entry, { file: entry.file, ...expectedUncertainty.get(entry.file), fallback: 'component' }, `${entry.file} uncertainty without the declaration`);
    }
    assert.equal(plan.fallback, plan.uncertainty.length > 0, 'fallback without the declaration');
    assert.deepEqual(plan.dispositions.filter((row) => row.disposition === 'run').map((row) => row.file), [], 'no test at all is selected without the declaration');
    for (const owner of S.RELEASE_AUTHORITY_OWNERS) {
      const row = plan.dispositions.find((candidate) => candidate.file === owner);
      assert.ok(row, `${owner} must still be discovered`);
      assert.notEqual(row.disposition, 'run', `${owner} must not run without the declaration`);
      assert.equal(row.reasons.some((reason) => reason?.manifest === RELEASE_AUTHORITY_CONTRACT_ID), false, `${owner} carries no manifest reason without the declaration`);
    }
    assert.notEqual(plan.dispositions.find((row) => row.file === sentinel).disposition, 'run', 'the unrelated sentinel must not run without the declaration');
  }
});

// ---------------------------------------------------------------------------
// The shared planner Git metadata transport must read a
// legitimate listing larger than Node's 1 MiB default, and the mutative fixture
// helpers must stay inside their own temporary repository.
// ---------------------------------------------------------------------------

test('base graph reads a legitimate 6,002-leaf metadata listing and reuses a seeded graph-only memo', (t) => {
  const { baseGraph } = require('../../../tools/test-plan');
  const root = pmkFixture.gitFixture({
    'lib/source.js': 'module.exports = 1;\n',
    'tests/source.test.js': "require('../lib/source');\n",
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const largeTree = pmkFixture.largeMetadataTree(root);
  const cachePath = path.join(root, 'base-graph-cache.json');

  // Cold production build over the SMALL tree: one listing, one real graph, no
  // scratch writes for the 6,000 padding leaves (they are out of scope for ['lib','tests']).
  const small = baseGraph(root, 'HEAD', ['lib', 'tests'], { cachePath });
  assert.equal(small.cacheHit, false);
  assert.ok(small.graph.edges.get('tests/source.test.js').has('lib/source.js'));

  // Computation fixture only: reuse the production-generated memo for the SAME roots
  // and replace ONLY its tree OID. This is a graph-only memo -- not a native receipt,
  // not prepared-source and not source-authority evidence.
  const memo = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  memo.tree = largeTree;
  fs.writeFileSync(cachePath, JSON.stringify(memo));

  // The large listing is still read and validated BEFORE the memo can hit, so the
  // pre-fix transport refuses it with ENOBUFS instead of resolving to an empty graph.
  const large = baseGraph(root, largeTree, ['lib', 'tests'], { cachePath });
  assert.equal(large.cacheHit, true, 'the seeded graph-only memo resolves only after the full large listing validates');
  assert.ok(large.graph.edges.get('tests/source.test.js').has('lib/source.js'));
});

// This case isolates the PRODUCTION CONTRACT RECORD (tests/test-contracts.json
// `inputs[]`): for each file-count baseline, the plan must select exactly the one
// owner that record declares, plus nothing component-wide. It is not a claim that
// this baseline has only one consumer in the tree -- tests-integration/ledger-merge-drivers.test.js
// separately owns the same two baselines through its own `// @test-inputs:` header,
// which is a read edge, not a contract declaration.
test('both production file-count baselines select only their declared root linter contract owner', (t) => {
  const { buildPlan } = require('../../../tools/test-plan');
  const { requiredPlanFiles } = require('../../../tools/test-plan-consumer');
  const owner = 'tests-integration/test-file-count-lint.test.js';
  const baselines = [`${S.CTM_DIR}/lint/test-file-count-baseline.json`, `${S.AGENT_DIR}/lint/test-file-count-baseline.json`];
  // Ownership comes from the REAL production record, filtered to exactly these two
  // inputs -- this test never invents a declaration that production does not carry.
  const production = JSON.parse(fs.readFileSync(path.join(S.__dirname, '..', 'tests', 'test-contracts.json'), 'utf8')).contracts;
  const declared = production.filter((contract) => contract.inputs.some((input) => baselines.includes(input)));
  assert.equal(declared.length, 1, 'production must declare exactly one file-count baseline owner');
  assert.equal(declared[0].id, 'test-file-count-baselines');
  assert.deepEqual(declared[0].inputs, baselines);
  const files = {
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: declared }),
    [owner]: "require('node:test')('owner', () => {});\n",
    [baselines[0]]: '{ "ceilings": {} }\n',
    [baselines[1]]: '{ "ceilings": {} }\n',
    [`${S.CTM_DIR}/lib/producer.js`]: 'module.exports = 1;\n',
    [`${S.CTM_DIR}/tests/dependent.test.js`]: "require('../lib/producer');\n",
    [`${S.CTM_DIR}/tests/unrelated-ctm.test.js`]: "require('node:test')('unrelated', () => {});\n",
    [`${S.AGENT_DIR}/tests/unrelated-memda.test.js`]: "require('node:test')('unrelated', () => {});\n",
  };
  const root = pmkFixture.gitFixture(files);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  for (const baseline of baselines) {
    fs.writeFileSync(path.join(root, baseline), '{ "ceilings": { "tests": 1 } }\n');
    const plan = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
    assert.deepEqual(plan.changes.map((change) => change.to), [baseline]);
    const required = requiredPlanFiles(plan);
    assert.deepEqual(required, [owner],
      `${baseline} must require exactly its declared root owner, with no component-wide unrelated rows`);
    assert.ok(plan.dispositions.find((row) => row.file === owner).reasons
      .some((reason) => reason.manifest === 'test-file-count-baselines' && reason.via === baseline));
    assert.deepEqual(plan.uncertainty, [], 'a declared baseline input adds no component or broad uncertainty');
    assert.equal(plan.fallback, false);
    fs.writeFileSync(path.join(root, baseline), files[baseline]);
  }

  // Control: an unknown same-project metadata input is still unowned and widens only
  // its own component -- the rule names its owner instead of falling back to the repository.
  const unknown = `${S.CTM_DIR}/lint/unknown-metadata.json`;
  fs.writeFileSync(path.join(root, unknown), '{}\n');
  const widened = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  assert.deepEqual(widened.uncertainty, [{ file: unknown, reason: 'unowned-path', fallback: 'component', component: 'ctm' }]);
  assert.deepEqual(widened.ownership, [{ file: unknown, owns: 'project:ctm', source: 'component', rule: null }]);
  assert.equal(widened.fallback, true);
  assert.equal(widened.dispositions.find((row) => row.file === `${S.CTM_DIR}/tests/unrelated-ctm.test.js`).disposition, 'scheduled-broad-lane');
  assert.equal(widened.dispositions.find((row) => row.file === `${S.AGENT_DIR}/tests/unrelated-memda.test.js`).disposition, 'not-impacted',
    'an unrelated project is never widened by a ctm-only unknown');
  fs.rmSync(path.join(root, unknown));

  // Control: a real JS input keeps its graph reach while the declared metadata input
  // adds its owner -- ownership is not a blanket exemption from real dependencies.
  fs.writeFileSync(path.join(root, `${S.CTM_DIR}/lib/producer.js`), 'module.exports = 2;\n');
  fs.writeFileSync(path.join(root, baselines[0]), '{ "ceilings": { "tests": 1 } }\n');
  const mixed = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  const mixedRequired = requiredPlanFiles(mixed);
  assert.ok(mixedRequired.includes(owner));
  assert.ok(mixedRequired.includes(`${S.CTM_DIR}/tests/dependent.test.js`),
    'the real JS dependency reach survives the declared metadata ownership');
  assert.deepEqual(mixedRequired.filter((file) => file.startsWith(`${S.CTM_DIR}/tests/`)),
    [`${S.CTM_DIR}/tests/dependent.test.js`], 'only the real dependency reach, not the whole ctm component');
  assert.deepEqual(mixed.uncertainty, []);
});

test('production CTM file-size baseline selects only its declared composer divergence owner', (t) => {
  const { buildPlan } = require('../../../tools/test-plan');
  const { requiredPlanFiles } = require('../../../tools/test-plan-consumer');
  const baseline = `${S.CTM_DIR}/lint/file-size-baseline.json`;
  const owner = `${S.CTM_DIR}/tests/composer-row-divergence.test.js`;
  const unrelatedCtm = `${S.CTM_DIR}/tests/unrelated-ctm.test.js`;
  const unrelatedMemda = `${S.AGENT_DIR}/tests/unrelated-memda.test.js`;
  // The composer divergence test reads the ceiling at
  // `path.join(__dirname, '..', 'lint', 'file-size-baseline.json')` -- a statically resolvable
  // path the graph already records in readReverse. That read reach is NOT enough to own the
  // input: the planner's separate unknown-input predicate also asks `graph.edges.has(file)`
  // (the require-edge map, which a JSON never appears in) and, with no manifest owner, records
  // `unmapped-executable-input` with a component fallback. The declaration is that authority.
  // It is taken from the REAL production record filtered to exactly this input -- this test
  // never invents a declaration production does not carry.
  const production = JSON.parse(fs.readFileSync(path.join(S.__dirname, '..', 'tests', 'test-contracts.json'), 'utf8')).contracts;
  const declared = production.filter((contract) => contract.inputs.includes(baseline));
  assert.equal(declared.length, 1, 'production must declare exactly one owner of packages/ctm/lint/file-size-baseline.json');
  assert.equal(declared[0].id, 'ctm-file-size-baseline');
  assert.deepEqual(declared[0].inputs, [baseline]);
  assert.deepEqual(declared[0].tests, [owner]);
  const files = {
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: declared }),
    [owner]: "require('node:test')('owner', () => {});\n",
    [baseline]: '{ "ceilings": {} }\n',
    [`${S.CTM_DIR}/lib/producer.js`]: 'module.exports = 1;\n',
    [`${S.CTM_DIR}/tests/dependent.test.js`]: "require('../lib/producer');\n",
    [unrelatedCtm]: "require('node:test')('unrelated', () => {});\n",
    [unrelatedMemda]: "require('node:test')('unrelated', () => {});\n",
  };
  const root = pmkFixture.gitFixture(files);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // An exact-baseline edit requires exactly its declared owner -- the manifest/via reason
  // carries the ownership, with no component-wide or broad rows and no uncertainty.
  fs.writeFileSync(path.join(root, baseline), '{ "ceilings": { "packages/ctm/tests/composer-row-divergence.test.js": 1 } }\n');
  const plan = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  assert.deepEqual(plan.changes.map((change) => change.to), [baseline]);
  assert.deepEqual(requiredPlanFiles(plan), [owner],
    'the file-size baseline must require exactly its declared owner, with no component-wide unrelated rows');
  assert.ok(plan.dispositions.find((row) => row.file === owner).reasons
    .some((reason) => reason.manifest === 'ctm-file-size-baseline' && reason.via === baseline));
  assert.deepEqual(plan.uncertainty, [], 'a declared baseline input adds no component or broad uncertainty');
  assert.equal(plan.fallback, false);
  assert.equal(plan.dispositions.find((row) => row.file === unrelatedCtm).disposition, 'not-impacted');
  assert.equal(plan.dispositions.find((row) => row.file === unrelatedMemda).disposition, 'not-impacted');
  fs.writeFileSync(path.join(root, baseline), files[baseline]);

  // Control: an unknown same-project metadata sibling is still unowned and widens only
  // its own component -- the rule names its owner instead of falling back to the repository.
  const unknown = `${S.CTM_DIR}/lint/unknown-metadata.json`;
  fs.writeFileSync(path.join(root, unknown), '{}\n');
  const widened = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  assert.deepEqual(widened.uncertainty, [{ file: unknown, reason: 'unowned-path', fallback: 'component', component: 'ctm' }]);
  assert.deepEqual(widened.ownership, [{ file: unknown, owns: 'project:ctm', source: 'component', rule: null }]);
  assert.equal(widened.fallback, true);
  assert.equal(widened.dispositions.find((row) => row.file === unrelatedCtm).disposition, 'scheduled-broad-lane');
  assert.equal(widened.dispositions.find((row) => row.file === unrelatedMemda).disposition, 'not-impacted',
    'an unrelated project is never widened by a ctm-only unknown');
  fs.rmSync(path.join(root, unknown));

  // Control: a real JS input keeps its graph reach while the declared metadata input adds
  // its owner -- ownership is not a blanket exemption from real dependencies.
  fs.writeFileSync(path.join(root, `${S.CTM_DIR}/lib/producer.js`), 'module.exports = 2;\n');
  fs.writeFileSync(path.join(root, baseline), '{ "ceilings": { "packages/ctm/tests/composer-row-divergence.test.js": 1 } }\n');
  const mixed = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  const mixedRequired = requiredPlanFiles(mixed);
  assert.ok(mixedRequired.includes(owner));
  assert.ok(mixedRequired.includes(`${S.CTM_DIR}/tests/dependent.test.js`),
    'the real JS dependency reach survives the declared metadata ownership');
  assert.deepEqual(mixedRequired.filter((file) => file.startsWith(`${S.CTM_DIR}/tests/`)).sort(),
    [owner, `${S.CTM_DIR}/tests/dependent.test.js`].sort(),
    'only the declared owner and the real dependency reach, not the whole ctm component');
  assert.deepEqual(mixed.uncertainty, []);
});

test('fixture Git helpers keep their own repository under a private decoy Git context', (t) => {
  // A private decoy repository: point the ambient Git context ONLY at it, then prove
  // the fixture helpers still create and commit inside their own temp repo and leave
  // the decoy's refs and index untouched. No real repository is ever a scenario target.
  const decoy = fs.mkdtempSync(path.join(S.tempRoot, 'git-decoy-'));
  let root;
  // Cleanup is registered BEFORE any mutative Git work: a later assertion failure still
  // tears the decoy down, and the fixture repo too as soon as its path is known.
  t.after(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(decoy, { recursive: true, force: true });
  });
  // A decoy needs a real committed tree: `git commit` in an empty directory exits 1 with
  // "nothing to commit", which is a fixture defect, not the behaviour under test.
  fs.writeFileSync(path.join(decoy, 'README.txt'), 'decoy sentinel\n');
  const decoyEnv = S.sanitizedGitEnv();
  for (const args of [['init', '-q'], ['config', 'user.email', 'decoy@example.com'], ['config', 'user.name', 'Decoy'], ['add', '.'], ['commit', '-q', '-m', 'decoy base']]) {
    const result = S.spawnSync('git', args, { cwd: decoy, encoding: 'utf8', env: decoyEnv });
    assert.equal(result.status, 0, result.stderr);
  }
  const decoyHead = S.spawnSync('git', ['rev-parse', 'HEAD'], { cwd: decoy, encoding: 'utf8', env: decoyEnv }).stdout.trim();
  const decoyIndex = fs.readFileSync(path.join(decoy, '.git', 'index'));
  const saved = {
    GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE, GIT_INDEX_FILE: process.env.GIT_INDEX_FILE,
  };
  process.env.GIT_DIR = path.join(decoy, '.git');
  process.env.GIT_WORK_TREE = decoy;
  process.env.GIT_INDEX_FILE = path.join(decoy, '.git', 'index');
  try {
    root = pmkFixture.gitFixture({ 'lib/source.js': 'module.exports = 1;\n' });
    fs.writeFileSync(path.join(root, 'lib/source.js'), 'module.exports = 2;\n');
    pmkFixture.gitCommitAll(root, 'fixture second commit');
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }

  for (const [key, value] of Object.entries(saved)) assert.equal(process.env[key], value, `${key} is restored`);
  assert.ok(fs.existsSync(path.join(root, '.git')), 'the fixture grew its own repository');
  const subjects = S.spawnSync('git', ['log', '--format=%s'], { cwd: root, encoding: 'utf8', env: decoyEnv }).stdout.trim().split('\n');
  assert.deepEqual(subjects, ['fixture second commit', 'base']);
  assert.equal(S.spawnSync('git', ['rev-parse', 'HEAD'], { cwd: decoy, encoding: 'utf8', env: decoyEnv }).stdout.trim(), decoyHead,
    'the decoy ref is unchanged');
  assert.ok(fs.readFileSync(path.join(decoy, '.git', 'index')).equals(decoyIndex), 'the decoy index is unchanged');
});

// Phase 1 (live declared-contract inputs), integration tier: the admission rule
// for `tests/test-contracts.json` globs that match NO tracked blob is exercised against
// a real Git world -- blobShas come from `git ls-files` in the fixture repository and the
// graph's parsed-source authority is the real loadOrBuildGraph output (never a hand-built
// graph, never an invented parsed-source record). A declared contract input whose glob
// resolves to zero blobs must refuse cache admission with `declared-input-missing` and
// print the exact offending glob; a glob that does match keeps the file eligible in
// silence, so the guard cannot be satisfied by disabling cache admission outright.
test('live contract inputs gate cache admission: an unmatched declared glob is uncached with its glob, a matched glob stays eligible', (t) => {
  const { annotateCacheEligibility } = require('../../../tools/test-runner-adapter');
  const { blobShaMap } = require('../../../tools/test-input-digest');
  const CONTRACT_TEST = 'proj/tests/x.test.js';

  // Every case gets its own complete Git world and its own graph: a shared world would
  // let one case's contracts file or cache file decide another case's verdict.
  const world = (input) => {
    const root = pmkFixture.gitFixture({
      'tools/lib-test-env.js': fs.readFileSync(require.resolve('../../../tools/lib-test-env.js'), 'utf8'),
      'tools/test-runner-adapter.js': 'module.exports = {};\n',
      'tools/test-process-launcher.js': 'module.exports = {};\n',
      'proj/public/js/a.js': 'module.exports = 1;\n',
      'proj/tests/x.test.js': "require('node:test')('x', () => {});\n",
      'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [{ tests: [CONTRACT_TEST], inputs: [input] }] }),
    });
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const loaded = S.loadOrBuildGraph(root, { roots: ['proj', 'bin'], cachePath: path.join(root, '.graph-cache.json') });
    loaded.graph.cacheSource = loaded.sourceAuthority;
    return { root, graph: loaded.graph, blobShaOf: blobShaMap(root) };
  };

  const annotate = ({ root, graph, blobShaOf }) => {
    const fileSpecs = [{ file: path.join(root, 'proj', 'tests', 'x.test.js'), resources: ['pure'] }];
    const lines = [];
    const original = process.stdout.write;
    process.stdout.write = (chunk) => { lines.push(String(chunk)); return true; };
    try {
      annotateCacheEligibility(fileSpecs, {
        projectRoot: path.join(root, 'proj'),
        repoRoot: root,
        project: 'ctm',
        graph,
        blobShaOf,
        quarantinedFiles: new Set(),
        flakyFile: path.join(root, 'no-such-ledger.jsonl'),
        fileTimeoutFn: () => 60_000,
        toolchainIdentity: { root: fs.realpathSync(root), shas: {
          adapterSha: blobShaOf.get('tools/test-runner-adapter.js'),
          launcherSha: blobShaOf.get('tools/test-process-launcher.js'),
          envLibSha: blobShaOf.get('tools/lib-test-env.js'),
        } },
      });
    } finally {
      process.stdout.write = original;
    }
    return { cache: fileSpecs[0].cache, output: lines.join('') };
  };

  for (const input of ['proj/public/missing-exact.js', 'proj/public/nowhere/*.js']) {
    const { cache, output } = annotate(world(input));
    assert.equal(cache.eligible, false, `${input} must refuse cache admission`);
    // The exact reason is the point: an unproven source authority or an unknown blob
    // would ALSO be `eligible: false`, so a weaker assertion would let a fixture fault
    // pass as the rule under test.
    assert.equal(cache.reason, 'declared-input-missing', `${input} must fail for its missing declared input`);
    assert.equal(output, `[test-suite] uncached: declared input not found ${CONTRACT_TEST}: ${input}\n`);
  }

  const matched = annotate(world('proj/public/js/*.js'));
  assert.equal(matched.cache.eligible, true, JSON.stringify(matched));
  assert.match(matched.cache.digest, /^[0-9a-f]{64}$/, 'a matched contract input still yields a real digest');
  assert.equal(matched.output, '', 'a matched contract input prints no uncached diagnostic');
});