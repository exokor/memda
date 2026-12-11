'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  classifySource,
  classifyProject,
  requiresWsRouterSingletonDirectly,
  wsRouterHelperBasenamesFor,
} = require('../tools/classify-test-groups');
const { loadTestGroups } = require('../tools/lib-test-groups');
const { deriveFileSpec } = require('../tools/test-runner-adapter');
const { maskNonCode } = require('../tools/lib/lint-mask');
const { projectDirs } = require('../tools/lib-repo-layout');

// The fixture world below models THIS tree, so its directory names come from the layout TABLE rather
// than from a literal (tools/lib-repo-layout.js#projectDirs): the OSS export moves packages/installer/ to
// packages/installer/ and packages/shared/ to packages/shared/, and a literal is exactly the spelling the
// export cannot map (a bare directory token is deliberately unmapped). The project IDS are renamed
// with the directories, so the lookup survives the export unchanged.
const LAYOUT_DIRS = projectDirs();
const INSTALLER_DIR = LAYOUT_DIRS['create-memda'];
const SHARED_DIR = LAYOUT_DIRS['shared-storage'];

function writeSource(root, relativePath, source) {
  const target = path.join(root, ...relativePath.split('/'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, source);
  return target;
}

function makeScopedClassificationWorld() {
  const repoRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'classify-explicit-scope-')));
  const childProcessSource = "const { execFileSync } = require('node:child_process');\nexecFileSync(process.execPath, ['-e', '']);\n";
  const pureSource = "const test = require('node:test');\ntest('plain', () => {});\n";
  const componentRoot = path.join(repoRoot, INSTALLER_DIR);
  writeSource(repoRoot, `${INSTALLER_DIR}/tests-integration/selected-child.test.js`, childProcessSource);
  writeSource(repoRoot, `${INSTALLER_DIR}/tests-integration/unselected-pure.test.js`, pureSource);
  writeSource(repoRoot, `${SHARED_DIR}/storage/tests-integration/selected-child.test.js`, childProcessSource);
  writeSource(repoRoot, `${INSTALLER_DIR}/lib/ws-router.js`, 'module.exports = {};\n');
  writeSource(repoRoot, `${INSTALLER_DIR}/tests/helpers/router-owner.js`, "module.exports = require('../../lib/ws-router');\n");
  writeSource(repoRoot, `${INSTALLER_DIR}/tests-e2e/nested-timing.test.js`, `${TM2_SOURCE}\nrequire('../tests/helpers/router-owner');\n`);

  const config = { groups: { 'child-process': { maxConcurrent: 2 } }, membership: {
    [`${INSTALLER_DIR}/tests-integration/unselected-pure.test.js`]: ['child-process'],
  } };
  const rootConfigPath = writeSource(repoRoot, 'tests/test-groups.json', JSON.stringify(config));
  const sharedRoot = path.join(repoRoot, SHARED_DIR);
  const sharedConfigPath = writeSource(sharedRoot, 'tests/test-groups.json', JSON.stringify(config));
  const componentConfigPath = writeSource(componentRoot, 'tests/test-groups.json', JSON.stringify(config));
  return {
    repoRoot, componentRoot, sharedRoot, rootConfigPath, sharedConfigPath, componentConfigPath,
    componentDir: INSTALLER_DIR, sharedDir: SHARED_DIR,
  };
}

test('session-host manager calls are classified as child-process work', () => {
  const source = `
    const { createSessionHostManager } = require('../lib/session-host-manager');
    const manager = createSessionHostManager({ usePool: true });
  `;
  assert.deepEqual(classifySource(source, maskNonCode(source)), ['child-process']);
});

test('session-host manager names in comments and strings do not classify a file', () => {
  const source = `
 // createSessionHostManager({ usePool: true });
    const example = 'createSessionHostManager()';
  `;
  assert.deepEqual(classifySource(source, maskNonCode(source)), []);
});

test('an unrelated local function with the same name is not classified', () => {
  const source = 'function createSessionHostManager() {}\ncreateSessionHostManager();';
  assert.deepEqual(classifySource(source, maskNonCode(source)), []);
});

// Every process-global sub-rule fires, at any
// depth (inside a before()/after(), matching the CLAUDE.md-mandated hygiene
// pattern), and a masked-string/comment mention never false-matches.
const PROCESS_GLOBAL_POSITIVES = {
  'process.env write (any depth)': `
    const test = require('node:test');
    test.before(() => { process.env.SOME_FLAG = '1'; });
  `,
  'delete process.env': `delete process.env.SOME_FLAG;`,
  'process.on': `process.on('exit', () => {});`,
  'process.once': `process.once('exit', () => {});`,
  'process.exit': `if (bad) process.exit(1);`,
  'process.chdir': `process.chdir('/tmp');`,
  'require.cache delete': `delete require.cache[require.resolve('./x')];`,
  'require.cache index assign': `require.cache['/x.js'] = undefined;`,
  'global.X assign': `global.myFlag = true;`,
  'globalThis.X assign': `globalThis.myFlag = true;`,
  'Date.now assign': `Date.now = () => 0;`,
  'console.X assign': `console.log = () => {};`,
  'fetch assign': `fetch = async () => {};`,
  'setTimeout assign': `setTimeout = () => {};`,
  'mock.timers.enable': `t.mock.timers.enable(['setTimeout']);`,
  'spawn(': `spawn('true');`,
  'execSync(': `execSync('true');`,
  '.listen(': `server.listen(0);`,
  "require('child_process')": `const cp = require('child_process');`,
  "require('node:child_process')": `const cp = require('node:child_process');`,
};

for (const [label, snippet] of Object.entries(PROCESS_GLOBAL_POSITIVES)) {
  test(`process-global: ${label}`, () => {
    const groups = classifySource(snippet, maskNonCode(snippet));
    assert.ok(groups.includes('process-global'), `expected process-global, got ${JSON.stringify(groups)}`);
  });
}

// Call-SHAPE checks (process.env write, process.on/exit/chdir, require.cache,
// global/console/timer assigns, the spawn family, .listen) are matched against
// `masked` text, so a comment or unrelated string mentioning them never
// false-positives -- the SAME masking discipline the pre-existing child-process/
// spawns-server rules already use. (A require()-STRING match is deliberately
// checked against the unmasked `source`, matching the pre-existing
// child-process rule's own convention -- masking a require() call's own
// argument would hide genuine requires too, so a fixture/doc string that
// happens to spell out `require('child_process')` verbatim is an accepted,
// pre-existing false-positive risk, not one this rule introduces.)
test('process-global: a masked comment/string mention of a call-shape rule does not classify a file', () => {
  const source = `
 // process.env.SOME_FLAG = '1';
 // spawn('true'); execSync('true'); server.listen(0);
    const example = "process.exit(1)";
  `;
  assert.deepEqual(classifySource(source, maskNonCode(source)), []);
});

test('process-global: installing the mr-dom-shim fake DOM is a global write made through the helper', () => {
  const source = "const shim = require('./helpers/mr-dom-shim.js');\nshim.installDocument();\n";
  assert.ok(classifySource(source, maskNonCode(source)).includes('process-global'));
  const destructured = "const { installDocument } = require('./helpers/mr-dom-shim');\ninstallDocument();\n";
  assert.ok(classifySource(destructured, maskNonCode(destructured)).includes('process-global'));
 // Requiring the shim only for its element/parser builders writes no global.
  const buildersOnly = "const { makeElement } = require('./helpers/mr-dom-shim');\nmakeElement('div');\n";
  assert.deepEqual(classifySource(buildersOnly, maskNonCode(buildersOnly)), []);
});

test('process-global: every real mr-dom-shim installDocument() caller stays out of unit bundles', () => {
  const testsDir = path.join(__dirname, '..', 'packages', 'ctm', 'tests');
  const callers = fs.readdirSync(testsDir)
    .filter((name) => name.endsWith('.test.js'))
    .map((name) => ({ name, source: fs.readFileSync(path.join(testsDir, name), 'utf8') }))
    .filter(({ source }) => /helpers\/mr-dom-shim/.test(source) && /installDocument\s*\(/.test(maskNonCode(source)));
  assert.ok(callers.length > 0, 'expected at least one installDocument() caller');
  for (const { name, source } of callers) {
    assert.ok(classifySource(source, maskNonCode(source), { rel: `tests/${name}` }).includes('process-global'), name);
  }
});

test('process-global: an equality comparison is not an assignment', () => {
  const source = `
    if (process.env.SOME_FLAG == '1') {}
    if (process.env.OTHER !== '1') {}
  `;
  assert.deepEqual(classifySource(source, maskNonCode(source)), []);
});

// Split seam: the splitter (tools/split-file/rewrite-ops.js moduleRefOp) emits
// `require` as the alias `S.__require`, so a part's `require.cache[x] = ...`
// arrives as `S.__require.cache[x] = ...`. The screen must see both spellings,
// and must not fire on an identifier that merely ends in the same letters.
test('process-global: require.cache mutations match through the split alias and never a lookalike identifier', () => {
  for (const source of [
    "require.cache['/x.js'] = undefined;",
    "delete require.cache[require.resolve('./x')];",
    "S.__require.cache['/x.js'] = undefined;",
    "delete S.__require.cache[S.__require.resolve('./x')];",
  ]) {
    assert.ok(classifySource(source, maskNonCode(source)).includes('process-global'), source);
  }
  for (const source of [
    "myrequire.cache['/x.js'] = undefined;",
    'delete myrequire.cache[path];',
  ]) {
    assert.deepEqual(classifySource(source, maskNonCode(source)), [], source);
  }
});

test('process-global: a split entry inherits the groups of its parts', () => {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'classify-split-entry-'));
  try {
    writeSource(projectRoot, 'tests/mocked-module.test.js', [
      "'use strict';",
      "const S = require('./mocked-module.test/state');",
      'S.__module = module; S.__require = require;',
      "require('./mocked-module.test/init/01');",
      '',
    ].join('\n'));
    writeSource(projectRoot, 'tests/mocked-module.test/state.js', 'module.exports = { state: {} };\n');
    writeSource(projectRoot, 'tests/mocked-module.test/init/01.js', [
      "'use strict';",
      "const S = require('../state');",
      "S.dbPath = S.__require.resolve('../db');",
      'S.__require.cache[S.dbPath] = { id: S.dbPath, exports: S.mockDb };',
      '',
    ].join('\n'));

    const membership = classifyProject(projectRoot);
    assert.deepEqual(membership['tests/mocked-module.test.js'], ['process-global']);
    assert.equal(membership['tests/mocked-module.test/init/01.js'], undefined,
      'split parts are not entries of their own');
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('process-global: a split entry whose parts hold no process-global construct stays ungrouped', () => {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'classify-split-clean-'));
  try {
    writeSource(projectRoot, 'tests/clean-split.test.js', [
      "'use strict';",
      "const S = require('./clean-split.test/state');",
      'S.__module = module; S.__require = require;',
      "require('./clean-split.test/init/01');",
      '',
    ].join('\n'));
    writeSource(projectRoot, 'tests/clean-split.test/state.js', 'module.exports = { state: {} };\n');
    writeSource(projectRoot, 'tests/clean-split.test/init/01.js',
      "const test = require('node:test');\ntest('plain', () => {});\n");

    const membership = classifyProject(projectRoot);
    assert.equal(membership['tests/clean-split.test.js'], undefined);
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

// A `*-suite.js` module under tests/helpers/ that an entry requires is that
// entry's test body (the gate counter suites were moved out of their
// entries for size headroom), so the entry inherits the suite's groups -- without
// it the entry reports none, leases one CPU slot, and its nested gate fixture's
// two-slot `create-memda-selected` request exceeds the ancestor's capacity.
const SPAWNING_SOURCE = "const { execFileSync } = require('node:child_process');\nexecFileSync(process.execPath, ['-e', '']);\n";

function makeSuiteHelperWorld() {
  const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'classify-suite-helper-')));
  writeSource(projectRoot, 'tests/helpers/spawn-runner-suite.js', SPAWNING_SOURCE);
  writeSource(projectRoot, 'tests-integration/suite-entry.test.js', [
    "'use strict';",
    "const { registerCases } = require('../tests/helpers/spawn-runner-suite');",
    'registerCases();',
    '',
  ].join('\n'));
  return projectRoot;
}

test('suite helper: an entry that only requires a spawning tests/helpers/*-suite inherits its groups', () => {
  const projectRoot = makeSuiteHelperWorld();
  try {
    const membership = classifyProject(projectRoot);
    assert.deepEqual(membership['tests-integration/suite-entry.test.js'], ['child-process', 'process-global']);
    assert.equal(membership['tests/helpers/spawn-runner-suite.js'], undefined,
      'a suite module is not an entry of its own');
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('suite helper: the rule stays narrow -- a required helper not named *-suite is not folded in', () => {
  const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'classify-nonsuite-helper-')));
  try {
    writeSource(projectRoot, 'tests/helpers/spawn-runner.js', SPAWNING_SOURCE);
    writeSource(projectRoot, 'tests-integration/non-suite-entry.test.js', [
      "'use strict';",
      "require('../tests/helpers/spawn-runner');",
      "const test = require('node:test');",
      "test('plain', () => {});",
      '',
    ].join('\n'));

    const membership = classifyProject(projectRoot);
    assert.equal(membership['tests-integration/non-suite-entry.test.js'], undefined);
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('suite helper: a *-suite require that resolves outside tests/helpers/ is ignored', () => {
  const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'classify-suite-outside-')));
  try {
    writeSource(projectRoot, 'tests-fixtures/helpers/spawn-runner-suite.js', SPAWNING_SOURCE);
    writeSource(projectRoot, 'tests-integration/outside-suite-entry.test.js', [
      "'use strict';",
      "require('../tests-fixtures/helpers/spawn-runner-suite');",
      "const test = require('node:test');",
      "test('plain', () => {});",
      '',
    ].join('\n'));

    const membership = classifyProject(projectRoot);
    assert.equal(membership['tests-integration/outside-suite-entry.test.js'], undefined,
      'only this classifier root\'s own tests/helpers/ carries the entry body');
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('suite helper: the explicit-files path classifies a suite-requiring entry like the directory path', () => {
  const projectRoot = makeSuiteHelperWorld();
  try {
    const entry = 'tests-integration/suite-entry.test.js';
    assert.deepEqual(
      classifyProject(projectRoot, { files: [entry], repoRoot: projectRoot })[entry],
      classifyProject(projectRoot)[entry],
    );
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

// A regression: decide-approval.test.js mocks
// its db through `S.__require.cache[...]` in the split part
// tests/decide-approval.test/init/01.js, so it must never be bundled with a
// sibling that has already loaded the real module.
test('process-global: the real split decision-approval entry is classified, not bundled', () => {
  const membership = classifyProject(path.resolve(__dirname, '..', 'packages', 'ctm'));
  assert.ok(membership['tests/decide-approval.test.js']?.includes('process-global'),
    `expected process-global, got ${JSON.stringify(membership['tests/decide-approval.test.js'])}`);
});

test('process-global: N-list C1 named sync-io-census files are flagged explicitly', () => {
  const source = "const test = require('node:test');\ntest('x', () => {});\n";
  const groups = classifySource(source, maskNonCode(source), { rel: 'tests/sync-io-census-budget.test.js' });
  assert.ok(groups.includes('process-global'));
  const unrelated = classifySource(source, maskNonCode(source), { rel: 'tests/unrelated.test.js' });
  assert.ok(!unrelated.includes('process-global'));
});

// ws-router-singleton: direct require, or via a tests/helpers/* module ONE
// level deep that itself directly requires one of the shared WS singletons.
test('ws-router-singleton: a direct require of the singleton lib is flagged', () => {
  const source = "const stateSync = require('../lib/ws/state-sync');";
  assert.deepEqual(classifySource(source, maskNonCode(source)), ['ws-router-singleton']);
});

test('ws-router-singleton: requiresWsRouterSingletonDirectly matches every named lib', () => {
  for (const lib of ['lib/ws/state-sync', 'lib/headless-term-service', 'lib/state-sync/frame-emitter', 'lib/ws-router']) {
    assert.ok(requiresWsRouterSingletonDirectly(`require('../${lib}')`), lib);
  }
  assert.ok(!requiresWsRouterSingletonDirectly("require('../lib/unrelated')"));
});

test('ws-router-singleton: a test requiring a flagged tests/helpers/* module inherits the group', () => {
  const source = "const probe = require('../tests/helpers/mirror-budget-probe');";
  const groups = classifySource(source, maskNonCode(source), {
    wsRouterHelperBasenames: new Set(['mirror-budget-probe']),
  });
  assert.deepEqual(groups, ['ws-router-singleton']);
});

test('ws-router-singleton: requiring an UNFLAGGED helper does not inherit the group', () => {
  const source = "const probe = require('../tests/helpers/temp-db');";
  const groups = classifySource(source, maskNonCode(source), {
    wsRouterHelperBasenames: new Set(['mirror-budget-probe']),
  });
  assert.deepEqual(groups, []);
});

test('wsRouterHelperBasenamesFor: end to end against a fixture project', () => {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'classify-ws-router-'));
  try {
    const helpersDir = path.join(projectRoot, 'tests', 'helpers');
    fs.mkdirSync(helpersDir, { recursive: true });
    fs.writeFileSync(path.join(helpersDir, 'flagged-helper.js'), "module.exports = require('../../lib/ws-router');\n");
    fs.writeFileSync(path.join(helpersDir, 'plain-helper.js'), "module.exports = { ok: true };\n");
    const basenames = wsRouterHelperBasenamesFor(projectRoot);
    assert.deepEqual([...basenames], ['flagged-helper']);

    const testsDir = path.join(projectRoot, 'tests');
    fs.writeFileSync(path.join(testsDir, 'a.test.js'), "require('./helpers/flagged-helper');\nconst test = require('node:test');\ntest('x', () => {});\n");
    fs.writeFileSync(path.join(testsDir, 'b.test.js'), "require('./helpers/plain-helper');\nconst test = require('node:test');\ntest('x', () => {});\n");
    const membership = classifyProject(projectRoot);
    assert.ok(membership['tests/a.test.js'].includes('ws-router-singleton'));
    assert.ok(!membership['tests/b.test.js'] || !membership['tests/b.test.js'].includes('ws-router-singleton'));
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('spawns-server: request-zone helper consumers are grouped, unrelated helpers are not', () => {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'classify-request-zone-'));
  try {
    const helpersDir = path.join(projectRoot, 'tests', 'helpers');
    const integrationDir = path.join(projectRoot, 'tests-integration');
    fs.mkdirSync(helpersDir, { recursive: true });
    fs.mkdirSync(integrationDir, { recursive: true });
    fs.writeFileSync(path.join(helpersDir, 'request-zone-server.js'), 'module.exports = {}\n');
    fs.writeFileSync(path.join(helpersDir, 'unrelated-helper.js'), 'module.exports = {}\n');
    fs.writeFileSync(path.join(integrationDir, 'request-zone-conformance.test.js'), "require('../tests/helpers/request-zone-server');\n");
    fs.writeFileSync(path.join(integrationDir, 'request-zone-kill-switch.test.js'), "require('../tests/helpers/request-zone-server');\n");
    fs.writeFileSync(path.join(integrationDir, 'unrelated.test.js'), "require('../tests/helpers/unrelated-helper');\n");

    const membership = classifyProject(projectRoot);
    for (const file of ['tests-integration/request-zone-conformance.test.js', 'tests-integration/request-zone-kill-switch.test.js']) {
      assert.ok(membership[file]?.includes('spawns-server'), `${file} should receive the server group`);
    }
    assert.ok(!membership['tests-integration/unrelated.test.js']?.includes('spawns-server'));
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

// The plugins resolve the core checkout through their own layout-neutral corePath() seam
// (plugins/*/tests/helpers/core-dir.js), which spells the module as SEPARATE string segments --
// so no literal `helpers/` slash ever appears in the source text and the slashed screen above
// cannot see it. Both spellings boot the same real fixture child, so both must carry the group;
// an unrelated corePath require must not. Without this, a file classified as process-global
// receives no broker port lease, so its fixture falls to the host-wide fallback allocator where a
// lasting sibling can already hold the port (EADDRINUSE -> readiness timeout -> hookFailed).
function corePathSegmentSource(segments) {
  return `const { corePath } = require('../tests/helpers/core-dir');\n`
    + `const { startServer } = require(corePath(${segments.map((s) => `'${s}'`).join(', ')}));\n`;
}

test('spawns-server: the corePath segment form of the server fixture is grouped, unrelated corePath requires are not', () => {
  const positives = [
    corePathSegmentSource(['ctm', 'tests', 'helpers', 'server-fixture']),      // the plugin fixture's segment form
    corePathSegmentSource(['ctm', 'tests', 'helpers', 'server-fixture.js']),   // explicit extension
    corePathSegmentSource(['ctm', 'tests', 'helpers', 'request-zone-server']), // the other fixture basename
    "const { startServer } = require(corePath(\"ctm\", \"tests\", \"helpers\", \"server-fixture\"));\n", // double quotes
  ];
  for (const source of positives) {
    assert.ok(classifySource(source, maskNonCode(source)).includes('spawns-server'), source);
  }

  const negatives = [
    corePathSegmentSource(['ctm', 'tests', 'helpers', 'wait-for']), // the fixture's own sibling helper
    corePathSegmentSource(['ctm', 'lib', 'auth-rules']),
    corePathSegmentSource(['tools', 'wait-for.js']),
    corePathSegmentSource(['ctm', 'tests', 'helpers']),             // a bare helpers directory, no module
  ];
  for (const source of negatives) {
    assert.ok(!classifySource(source, maskNonCode(source)).includes('spawns-server'), source);
  }
});

// Fixed-port is a SUBSET of spawns-server -- only a
// file that actually spawns a server binds a port. Within such a file a NON-zero numeric
// literal in a port-binding position (`.listen(<digits>)`, `port: <digits>`,
// `port = <digits>`) is fixed; `listen(0)` / `port: 0` / an identifier (`port: p`) is
// ephemeral and stays out of the group.
function spawnsServerSource(body) {
  return `const http = require('node:http');\nhttp.createServer((req, res) => res.end()).listen(0);\n${body}\n`;
}

test('fixed-port: a spawns-server file with a non-zero literal .listen() port is fixed; listen(0) or an identifier is not', () => {
  const listenSource = (arg) => `const http = require('node:http');\nhttp.createServer((req, res) => res.end()).listen(${arg});\n`;
  const fixed = [listenSource('8080'), listenSource('3456'), listenSource('18080, () => {})')];
  for (const source of fixed) {
    assert.ok(classifySource(source, maskNonCode(source)).includes('spawns-server'), source);
    assert.ok(classifySource(source, maskNonCode(source)).includes('fixed-port'), source);
  }
  const ephemeral = [listenSource('0'), listenSource('0, "127.0.0.1"'), listenSource('somePort')];
  for (const source of ephemeral) {
    assert.ok(classifySource(source, maskNonCode(source)).includes('spawns-server'), source);
    assert.ok(!classifySource(source, maskNonCode(source)).includes('fixed-port'), source);
  }
});

test('fixed-port: a port: / port = binding on a server file is fixed; a value passed to a helper, or a bare literal in a non-server file, is not', () => {
  const fixed = [
    spawnsServerSource('const opts = { port: 3457 };'),
    spawnsServerSource('let port = 18080;'),
    spawnsServerSource('const cfg = {};\ncfg.port = 9000;'),
  ];
  for (const source of fixed) {
    assert.ok(classifySource(source, maskNonCode(source)).includes('fixed-port'), source);
  }
 // A value handed to a helper under a different key (`ownPort: 3456`) is not a port
 // binding position, so a file that itself listens on 0 stays ephemeral.
  const ownPort = spawnsServerSource('const opts = { ownPort: 3456 };\nstartServer(opts);');
  assert.ok(!classifySource(ownPort, maskNonCode(ownPort)).includes('fixed-port'), ownPort);
 // A fixed literal in a file that does NOT spawn a server is not fixed-port.
  for (const source of ['const primary = 3456;', 'const opts = { port: 18080 };', 'let port = 3457;']) {
    assert.ok(!classifySource(source, maskNonCode(source)).includes('spawns-server'), source);
    assert.ok(!classifySource(source, maskNonCode(source)).includes('fixed-port'), source);
  }
});

test('fixed-port: a port-binding shape inside a comment or string literal is masked', () => {
 // The mask blanks the binding shape, so a server file whose only port mention lives
 // in a comment or string (and whose real listen is 0) is NOT fixed-port.
  for (const tail of [
    '// server.listen(8080);',
    '// const opts = { port: 18080 };',
    'const note = "server.listen(8080)";',
    'const note = "port: 18080";',
  ]) {
    const source = spawnsServerSource(tail);
    assert.ok(!classifySource(source, maskNonCode(source)).includes('fixed-port'), source);
  }
});

// The classifier group feeds resource derivation --
// a fixed-port server file carries the extra 'fixed-port' resource alongside
// local-server; a file that only names a fixed port (no server of its own) still leaves
// the pure class; an ephemeral-port server file gets local-server alone.
test('fixed-port: resource derivation adds the fixed-port resource next to local-server', () => {
  const both = { groups: {}, membership: { 'tests/fixed.test.js': ['spawns-server', 'fixed-port'] } };
  const serverSpec = deriveFileSpec({ project: 'ctm', file: 'tests/fixed.test.js', groupsConfig: both, attempts: 1 });
  assert.deepEqual(serverSpec.resources, ['local-server', 'fixed-port']);
  assert.equal(serverSpec.portCount, 1, 'a fixed-port server still leases a broker port slot');

  const portOnly = { groups: {}, membership: { 'tests/port-only.test.js': ['fixed-port'] } };
  assert.deepEqual(
    deriveFileSpec({ project: 'ctm', file: 'tests/port-only.test.js', groupsConfig: portOnly, attempts: 1 }).resources,
    ['fixed-port'],
  );

  const ephemeral = { groups: {}, membership: { 'tests/ephemeral.test.js': ['spawns-server'] } };
  assert.deepEqual(
    deriveFileSpec({ project: 'ctm', file: 'tests/ephemeral.test.js', groupsConfig: ephemeral, attempts: 1 }).resources,
    ['local-server'],
  );
});

// An e2e file asserting a wall-clock upper bound runs alone.
const TM2_SOURCE = `
  const test = require('node:test');
  const assert = require('node:assert/strict');
  test('fast enough', () => {
    const started = Date.now();
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 500);
  });
`;
const NO_TM2_SOURCE = `
  const test = require('node:test');
  const assert = require('node:assert/strict');
  test('plain', () => { assert.equal(1, 1); });
`;

test('wall-clock: an e2e file with a TM-2 site is in the group', () => {
  const groups = classifySource(TM2_SOURCE, maskNonCode(TM2_SOURCE), { rel: 'tests-e2e/latency.test.js' });
  assert.ok(groups.includes('wall-clock'));
});

test('wall-clock: the same content under tests/ is not in the group', () => {
  const groups = classifySource(TM2_SOURCE, maskNonCode(TM2_SOURCE), { rel: 'tests/latency.test.js' });
  assert.ok(!groups.includes('wall-clock'));
});

test('wall-clock: an e2e file without a TM-2 site is not in the group', () => {
  const groups = classifySource(NO_TM2_SOURCE, maskNonCode(NO_TM2_SOURCE), { rel: 'tests-e2e/plain.test.js' });
  assert.ok(!groups.includes('wall-clock'));
});

test('explicit root source scope classifies nested component owners without widening', () => {
  const world = makeScopedClassificationWorld();
  try {
    const dir = world.componentDir;
    const child = path.join(world.repoRoot, `${dir}/tests-integration/selected-child.test.js`);
    const pure = path.join(world.repoRoot, `${dir}/tests-integration/unselected-pure.test.js`);
    const rootGroups = loadTestGroups(world.rootConfigPath, world.repoRoot, {
      files: [child, pure], repoRoot: world.repoRoot,
    });
    assert.deepEqual(rootGroups.groups, { 'child-process': { maxConcurrent: 2 } }, 'group caps remain config-owned');
    assert.deepEqual(Object.keys(rootGroups.membership), [`${dir}/tests-integration/selected-child.test.js`]);
    assert.deepEqual(rootGroups.membership[`${dir}/tests-integration/selected-child.test.js`], ['child-process', 'process-global']);
    const rootSpec = deriveFileSpec({
      project: 'root', projectRoot: world.repoRoot,
      file: `${dir}/tests-integration/selected-child.test.js`, groupsConfig: rootGroups,
    });
    assert.deepEqual(rootSpec.resources, ['filesystem']);
    assert.deepEqual(rootSpec.resource, { cpuSlots: 2, memoryBytes: 1024 * 1024 * 1024 });
    for (const alias of [
      `./${dir}/tests-integration/selected-child.test.js`,
      `${dir}/tests-integration/../tests-integration/selected-child.test.js`,
      child,
    ]) {
      const aliasSpec = deriveFileSpec({ project: 'root', projectRoot: world.repoRoot, file: alias, groupsConfig: rootGroups });
      assert.deepEqual(aliasSpec.resources, ['filesystem'], alias);
      assert.deepEqual(aliasSpec.resource, { cpuSlots: 2, memoryBytes: 1024 * 1024 * 1024 }, alias);
      assert.equal(aliasSpec.file, alias, 'classification normalization preserves the caller file identity');
    }
    assert.deepEqual(
      deriveFileSpec({ project: 'root', projectRoot: world.repoRoot, file: `${dir}/tests-integration/unselected-pure.test.js`, groupsConfig: rootGroups }),
      {
        file: `${dir}/tests-integration/unselected-pure.test.js`, attempts: 1, resources: ['pure'],
        resource: { cpuSlots: 1, memoryBytes: 512 * 1024 * 1024 }, networkClass: 'local-only',
        networkAllowlist: [], portCount: 0, expectedSkips: [], runLiveE2e: false,
      },
    );

  } finally {
    fs.rmSync(world.repoRoot, { recursive: true, force: true });
  }
});

test('explicit shared-cwd scope classifies shared-storage nested source', () => {
  const world = makeScopedClassificationWorld();
  try {
    const sharedChild = path.join(world.sharedRoot, 'storage/tests-integration/selected-child.test.js');
    const sharedGroups = loadTestGroups(world.sharedConfigPath, world.sharedRoot, {
      files: [sharedChild], repoRoot: world.repoRoot,
    });
    assert.deepEqual(Object.keys(sharedGroups.membership), ['storage/tests-integration/selected-child.test.js']);
    const sharedSpec = deriveFileSpec({
      project: 'root', projectRoot: world.sharedRoot,
      file: 'storage/tests-integration/selected-child.test.js', groupsConfig: sharedGroups,
    });
    assert.deepEqual(sharedSpec.resources, ['filesystem']);
    assert.deepEqual(sharedSpec.resource, { cpuSlots: 2, memoryBytes: 1024 * 1024 * 1024 });
  } finally {
    fs.rmSync(world.repoRoot, { recursive: true, force: true });
  }
});

test('explicit component scope preserves nested e2e identity, helper owner, empty scope, and default cache', () => {
  const world = makeScopedClassificationWorld();
  try {
    const componentDefaultBefore = structuredClone(loadTestGroups(world.componentConfigPath, world.componentRoot).membership);
    const e2eFile = path.join(world.componentRoot, 'tests-e2e/nested-timing.test.js');
    const componentScoped = loadTestGroups(world.componentConfigPath, world.componentRoot, {
      files: [e2eFile], repoRoot: world.repoRoot,
    });
    assert.deepEqual(componentScoped.membership, {
      'tests-e2e/nested-timing.test.js': ['wall-clock', 'ws-router-singleton'],
    }, 'nested e2e identity and its one-level helper owner use packages/installer roots');
    const componentEmpty = loadTestGroups(world.componentConfigPath, world.componentRoot, { files: [], repoRoot: world.repoRoot });
    assert.deepEqual(componentEmpty.membership, {}, 'an explicit empty scope does not fall back to directory discovery');
    assert.deepEqual(loadTestGroups(world.componentConfigPath, world.componentRoot).membership, componentDefaultBefore,
      'explicit scope leaves the memoized default membership unchanged');
  } finally {
    fs.rmSync(world.repoRoot, { recursive: true, force: true });
  }
});

test('explicit classifier scopes reject malformed and missing source paths with safe typed errors', () => {
  const world = makeScopedClassificationWorld();
  try {
    const secretPath = path.join(world.componentRoot, 'tests-integration', 'secret-marker-missing.test.js');
    const attempts = [
      () => classifyProject(world.componentRoot, { files: 'tests/one.test.js', repoRoot: world.repoRoot }),
      () => classifyProject(world.componentRoot, { files: undefined, repoRoot: world.repoRoot }),
      () => classifyProject(world.componentRoot, { files: [42], repoRoot: world.repoRoot }),
      () => classifyProject(world.componentRoot, { files: [secretPath], repoRoot: world.repoRoot }),
      () => classifyProject(world.rootConfigPath, { files: [], repoRoot: world.repoRoot }),
      () => classifyProject(world.componentRoot, { files: [], repoRoot: world.rootConfigPath }),
      () => loadTestGroups(world.componentConfigPath, world.componentRoot, { files: [secretPath], repoRoot: world.repoRoot }),
    ];
    const errors = attempts.map((attempt) => {
      let captured;
      assert.throws(attempt, (error) => { captured = error; return true; });
      assert.equal(captured.code, 'TEST_RESOURCE_ADMISSION_CLASSIFICATION');
      assert.equal(captured.exitCode, 3);
      assert.equal(captured.message, 'selected test resource classification is unavailable');
      assert.equal(captured.cause, undefined, 'private source errors do not escape as public causes');
      assert.doesNotMatch(captured.message, /secret-marker-missing|classify-explicit-scope/);
      return captured;
    });
    assert.ok(errors.every((error) => error.message === errors[0].message), 'classification refusals use one fixed safe message');
  } finally {
    fs.rmSync(world.repoRoot, { recursive: true, force: true });
  }
});

test('explicit source scope retains both lexical identities for one physical component source', () => {
  const world = makeScopedClassificationWorld();
  try {
    const aliasRoot = path.join(world.repoRoot, 'linked-create');
    fs.symlinkSync(world.componentRoot, aliasRoot, 'dir');
    const aliasFile = 'linked-create/tests-integration/selected-child.test.js';
    const componentFile = `${world.componentDir}/tests-integration/selected-child.test.js`;
    const scoped = loadTestGroups(world.rootConfigPath, world.repoRoot, {
      files: [aliasFile, componentFile], repoRoot: world.repoRoot,
    });
    assert.deepEqual(Object.keys(scoped.membership).sort(), [aliasFile, componentFile].sort());
    for (const file of [aliasFile, componentFile]) {
      assert.deepEqual(scoped.membership[file], ['child-process', 'process-global'], file);
      const spec = deriveFileSpec({ project: 'root', projectRoot: world.repoRoot, file, groupsConfig: scoped });
      assert.deepEqual(spec.resources, ['filesystem'], file);
      assert.deepEqual(spec.resource, { cpuSlots: 2, memoryBytes: 1024 * 1024 * 1024 }, file);
      assert.equal(spec.file, file, 'classification does not rewrite the caller file identity');
    }
  } finally {
    fs.rmSync(world.repoRoot, { recursive: true, force: true });
  }
});

test('explicit source scope retains root e2e classification through a physical symlink alias', () => {
  const world = makeScopedClassificationWorld();
  try {
    const e2eFile = writeSource(world.repoRoot, 'tests-e2e/selected-budget.test.js', TM2_SOURCE);
    const aliasRoot = path.join(world.repoRoot, 'linked-e2e');
    fs.symlinkSync(path.dirname(e2eFile), aliasRoot, 'dir');
    const aliasFile = 'linked-e2e/selected-budget.test.js';
    const physicalFile = 'tests-e2e/selected-budget.test.js';
    const scoped = loadTestGroups(world.rootConfigPath, world.repoRoot, {
      files: [aliasFile, physicalFile], repoRoot: world.repoRoot,
    });
    assert.deepEqual(Object.keys(scoped.membership).sort(), [aliasFile, physicalFile].sort());
    assert.deepEqual(scoped.membership[aliasFile], ['wall-clock']);
    assert.deepEqual(scoped.membership[physicalFile], ['wall-clock']);
  } finally {
    fs.rmSync(world.repoRoot, { recursive: true, force: true });
  }
});

// Legacy split loaders have no reload guard: their require.cache writes live only in emitted parts,
// through the state seam (`S.__require.cache[...]`). Keep classifying those entries by logical source
// so they remain ineligible for bundling (decide-approval.test.js). Current loaders also contain
// their own scoped cache eviction and must independently be classified as process-global.
test('process-global: a split test entry is classified by its logical source, not its loader', () => {
  const { spawnSync } = require('node:child_process');
  const { analyze } = require('../tools/split-file/analyze');
  const { plan: makePlan } = require('../tools/split-file/plan');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'classify-split-')));
  try {
    const entry = 'tests/mocky.test.js';
    const source = [
      "'use strict';",
      "const test = require('node:test');",
      "const KEY = 'fixture-key';",
      'let installs = 0;',
      '',
      'function installMock() {',
      '  installs += 1;',
      '  require.cache[KEY] = { exports: {} };',
      '  return KEY;',
      '}',
      '',
      'function removeMock() {',
      '  delete require.cache[KEY];',
      '  return KEY;',
      '}',
      '',
      "test('mock round trip', () => { installMock(); removeMock(); });",
      '',
    ].join('\n');
    fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(root, entry), source);
    const plan = makePlan(analyze(source, { entry }), { entry, layoutDir: 'tests/mocky.test', target: 10, cap: 1500 });
    assert.ok(plan.parts.length > 0, 'the fixture must move the require.cache writers into parts');
    const planPath = 'lint/split-plans/tests-mocky.test.json';
    fs.mkdirSync(path.join(root, 'lint', 'split-plans'), { recursive: true });
    fs.writeFileSync(path.join(root, planPath), `${JSON.stringify(plan, null, 2)}\n`);
    const run = spawnSync(process.execPath, [require('../packages/shared/repo-root').binScript('split-file.js', __dirname), 'apply', '--plan', planPath], { cwd: root, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);

    const loader = fs.readFileSync(path.join(root, entry), 'utf8');
    assert.ok(classifySource(loader, maskNonCode(loader), { rel: entry }).includes('process-global'),
      'current loaders expose their own cache eviction');
 // Recreate the legacy entry using its unchanged load sequence, without the newer reload guard.
 // The real emitted parts and manifest remain, including the cache writes hidden from this entry.
    const loadStart = loader.indexOf('const S = require(');
    assert.ok(loadStart > 0);
    const legacyLoader = loader.slice(loadStart);
    fs.writeFileSync(path.join(root, entry), legacyLoader);
    assert.ok(!classifySource(legacyLoader, maskNonCode(legacyLoader), { rel: entry }).includes('process-global'),
      'the legacy loader alone hides the writes');
    assert.ok(classifyProject(root, { files: [entry], repoRoot: root })[entry].includes('process-global'), 'explicit-file path');
    assert.ok(classifyProject(root)[entry].includes('process-global'), 'directory path');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
