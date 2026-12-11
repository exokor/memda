'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { evaluatePins, resolveDenyTermRefs, termHash } = require('../tools/source-pin-lint');

const REPO_ROOT = path.resolve(__dirname, '..');
const { projectDirs, NAME_TO_PROJECT } = require('../tools/lib-repo-layout');
const CTM_DIR = projectDirs(REPO_ROOT).ctm;
const AGENT_DIR = projectDirs(REPO_ROOT)[NAME_TO_PROJECT.get('@memda/agent')];
const LINT_BIN = path.join(REPO_ROOT, 'tools', 'source-pin-lint.js');
const CTM_PIN_CONFIG = path.join(REPO_ROOT, CTM_DIR, 'lint', 'source-pins.json');
// the export tooling -- and so routing.json -- is tools-only: the OSS export routes the directory away.
// The two cases below that need the REAL table skip when it is not here (derived from the bin dir,
// never spelled, so this file holds in the export too); every other case runs in both trees.
const ROUTING = path.join(path.dirname(LINT_BIN), 'export', 'routing.json');
const ROUTING_SKIP = 'tools/export/routing.json is tools-only and not exported';

test('browser companion pins keep the order assertion against the first actual emitted script', () => {
  const { relocateBrowserCompanionPins } = require('../tools/split-file/ledgers-browser-pins');
  const entry = `${CTM_DIR}/public/js/message-renderer.js`;
  const file = `${CTM_DIR}/public/m/index.html`;
  const first = `${CTM_DIR}/public/js/message-renderer/core.js`;
  const text = '<script src="/js/conversation-turn-cards.js"></script>\n<script src="/js/message-renderer/core.js?v=TOKEN"></script>';
  const pin = { id: 'loads-before-renderer', target: 'public/m/index.html', raw: true,
    must: ['conversation-turn-cards\\.js[\\s\\S]*message-renderer\\.js'],
    why: 'the shared cards must load before the renderer', from: 'original-contract' };
  const original = JSON.parse(JSON.stringify(pin));
  const context = { entry, manifest: { version: 2, kind: 'browser-iife', browserFiles: [first],
    companions: [{ file, role: 'html', originalTagOrAsset: '<script src="/js/message-renderer.js?v=TOKEN"></script>' }] },
  emitted: () => text, failures: [] };
  const document = { pins: [pin, { id: 'unrelated', target: 'public/m/app.js', must: ['message-renderer\\.js'] }] };
  assert.equal(relocateBrowserCompanionPins(context, document, CTM_DIR), 1);
  assert.equal(pin.must[0], 'conversation-turn-cards\\.js[\\s\\S]*message-renderer/core\\.js');
  assert.deepEqual({ ...pin, must: original.must }, original, 'all other assertion metadata stays exact');
  assert.deepEqual(document.pins[1].must, ['message-renderer\\.js']);
  const { tmpRoot } = makeTempProject();
  fs.mkdirSync(path.join(tmpRoot, 'public/m'), { recursive: true });
  fs.writeFileSync(path.join(tmpRoot, pin.target), text);
  assert.deepEqual(evaluatePins([pin], tmpRoot).failures, []);
  pin.must = [...original.must];
  context.emitted = () => text.split('\n').reverse().join('\n');
  assert.equal(relocateBrowserCompanionPins(context, { pins: [pin] }, CTM_DIR), 0);
  assert.equal(context.failures.length, 1, 'reordered scripts cannot be admitted by rewriting a regex');
  assert.deepEqual(pin, original, 'failed proof leaves the assertion untouched');
  context.manifest.version = 1;
  assert.equal(relocateBrowserCompanionPins(context, { pins: [pin] }, CTM_DIR), 0);
});

test('MCP native proof wiring is pinned and deleting its registration fails closed', (t) => {
  const { loadPins } = require('../tools/source-pin-lint');
  const { projectRoot, pins } = loadPins(['--config', path.join(REPO_ROOT, AGENT_DIR, 'lint', 'source-pins.json')]);
  const censusPins = pins.filter((pin) => pin.id.startsWith('mcp-census-'));
  assert.equal(censusPins.length, 3, 'native census registration, assertions and fast boundary need pins');
  assert.deepEqual(evaluatePins(censusPins, projectRoot).failures, []);
  const target = path.join(projectRoot, 'tests-slow', 'mcp-gateway-survival-soak.test.js');
  const readFileSync = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    const result = readFileSync.call(fs, file, ...args);
    return String(file) === target
      ? String(result).replace('registerNativeCensusTests(test);', '/* removed native registration */')
      : result;
  });
  const failures = evaluatePins(censusPins, projectRoot).failures;
  assert.equal(failures.some((failure) => failure.pin.id === 'mcp-census-native-registration'), true);
});

// Every scratch project is registered here and removed by the file-level `after()` hook below: the
// host TMPDIR has no sweep, so a case without its own try/finally would leave the tree behind.
const scratchDirs = [];

test.after(() => {
  for (const dir of scratchDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function makeTempProject() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'source-pin-lint-'));
  scratchDirs.push(tmpRoot);
  fs.writeFileSync(path.join(tmpRoot, 'target-a.js'), "'use strict';\nfunction alpha() { return 1; }\nmodule.exports = { alpha };\n");
  fs.writeFileSync(path.join(tmpRoot, 'target-b.js'), "'use strict';\nfunction beta() { return 2; }\nmodule.exports = { beta };\n");
  const lintDir = path.join(tmpRoot, 'lint');
  fs.mkdirSync(lintDir, { recursive: true });
  return { tmpRoot, lintDir };
}

function writePins(lintDir, pins) {
  const configPath = path.join(lintDir, 'source-pins.json');
  fs.writeFileSync(configPath, JSON.stringify({ pins }));
  return configPath;
}

// A synthetic routing config for `--routing` / evaluatePins's `routing` option (never a real term).
function writeRouting(tmpRoot, routing) {
  const routingPath = path.join(tmpRoot, 'routing.json');
  fs.writeFileSync(routingPath, JSON.stringify(routing));
  return routingPath;
}

function run(args) {
  return spawnSync(process.execPath, [LINT_BIN, ...args], { encoding: 'utf8' });
}

test('a satisfied pin passes', () => {
  const { lintDir } = makeTempProject();
  const configPath = writePins(lintDir, [
    { id: 'p1', target: 'target-a.js', must: ['function alpha'], why: 'alpha must exist', from: 'test' },
  ]);
  const result = run(['--config', configPath]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /ok \(1 pins over 1 targets\)/);
});

test('a missed must fails with its why', () => {
  const { lintDir } = makeTempProject();
  const configPath = writePins(lintDir, [
    { id: 'p2', target: 'target-a.js', must: ['function gamma'], why: 'gamma should exist', from: 'test' },
  ]);
  const result = run(['--config', configPath]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /FAIL p2 target-a\.js: must \/function gamma\/ not found/);
  assert.match(result.stderr, /why: gamma should exist/);
});

test('a matched mustNot fails', () => {
  const { lintDir } = makeTempProject();
  const configPath = writePins(lintDir, [
    { id: 'p3', target: 'target-a.js', mustNot: ['function alpha'], why: 'alpha must be removed', from: 'test' },
  ]);
  const result = run(['--config', configPath]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /FAIL p3 target-a\.js: mustNot \/function alpha\/ found/);
});

test('a missing target exits 2', () => {
  const { lintDir } = makeTempProject();
  const configPath = writePins(lintDir, [
    { id: 'p4', target: 'does-not-exist.js', must: ['x'], why: 'n/a', from: 'test' },
  ]);
  const result = run(['--config', configPath]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /FAIL p4 does-not-exist\.js: target file does not exist/);
});

test('each distinct target is read exactly once across 3 pins', (t) => {
  const { tmpRoot, lintDir } = makeTempProject();
  const configPath = writePins(lintDir, [
    { id: 'p5', target: 'target-a.js', must: ['function alpha'], why: 'n/a', from: 'test' },
    { id: 'p6', target: 'target-a.js', must: ['module.exports'], why: 'n/a', from: 'test' },
    { id: 'p7', target: 'target-b.js', must: ['function beta'], why: 'n/a', from: 'test' },
  ]);

  const realReadFileSync = fs.readFileSync;
  const readCounts = new Map();
  t.mock.method(fs, 'readFileSync', (file, ...rest) => {
    const key = String(file);
    readCounts.set(key, (readCounts.get(key) || 0) + 1);
    return realReadFileSync.call(fs, file, ...rest);
  });

  const { evaluatePins, loadPins } = require('../tools/source-pin-lint');
  const { projectRoot, pins } = loadPins(['--config', configPath]);
  const { failures } = evaluatePins(pins, projectRoot);
  assert.deepEqual(failures, []);

  const targetAReads = [...readCounts.entries()].filter(([key]) => key.endsWith('target-a.js'));
  const targetBReads = [...readCounts.entries()].filter(([key]) => key.endsWith('target-b.js'));
  assert.equal(targetAReads.reduce((sum, [, n]) => sum + n, 0), 1, 'target-a.js should be read exactly once across its 2 pins');
  assert.equal(targetBReads.reduce((sum, [, n]) => sum + n, 0), 1, 'target-b.js should be read exactly once');

  void tmpRoot;
});


test('pins preserve explicit regex flags and whole-file anchors', () => {
  const { tmpRoot, lintDir } = makeTempProject();
  try {
    const config = writePins(lintDir, [{ id: 'flags', target: 'target-a.js', raw: true, flags: 'i', must: ['FUNCTION ALPHA'] }]);
    assert.equal(run(['--config', config]).status, 0);
    writePins(lintDir, [{ id: 'anchor', target: 'target-a.js', raw: true, flags: '', must: ['^function alpha'] }]);
    assert.notEqual(run(['--config', config]).status, 0, 'a later line cannot satisfy a whole-file anchor');
  } finally { fs.rmSync(tmpRoot, { recursive: true, force: true }); }
});

function writeAuthorityPinFixture(source, target) {
  const { logicalTargetEntry } = require('../tools/source-pin-lint');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'source-pin-authority-'));
  scratchDirs.push(root);
  const entry = logicalTargetEntry(target);
  if (!entry) {
    const destination = path.join(root, target);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, source);
    return root;
  }
  const { analyze } = require('../tools/split-file/analyze');
  const { plan: makePlan } = require('../tools/split-file/plan');
  const { sortValue } = require('../tools/split-file');
  const { emitCjs, sha256, writeTree } = require('../tools/split-file/emit-cjs');
  const { planPathFor, writePositions } = require('../tools/logical-source');
  const model = analyze(source, { entry, kind: 'cjs' });
  const plan = makePlan(model, {
    entry, layoutDir: entry.replace(/\.js$/, ''), target: 1000, cap: 1500,
    sourceSha256: sha256(source),
  });
  assert.deepEqual(plan.refusals, [], 'the authority fixture must split cleanly');
  const planPath = planPathFor(entry);
  const planText = `${JSON.stringify(sortValue(plan), null, 2)}\n`;
  const { files, manifest } = emitCjs({ source, model, plan, planPath, planSha256: sha256(planText) });
  writeTree(root, files, manifest, entry);
  fs.mkdirSync(path.dirname(path.join(root, planPath)), { recursive: true });
  fs.writeFileSync(path.join(root, planPath), planText);
  writePositions(entry, { root });
  return root;
}

test('the v20 authority pin accepts a derived target and keeps its migration guards', () => {
  const pin = JSON.parse(fs.readFileSync(CTM_PIN_CONFIG, 'utf8')).pins.find(
    ({ id }) => id === 'b1-session-runtime-authority-v20',
  );
  assert.ok(pin, 'the real v20 authority pin must exist');
  const [registrationPattern, authoritySchemaPattern] = pin.must;
 // Start at line one so the tiny all-init program has canonical source spans.
  const derivedTargetFixture = `const migrationSteps = { 19: migrateToV19, 20: migrateToV20 };
const ladderVersions = [19, 20];
const info = { targetVersion: ladderVersions[ladderVersions.length - 1] };
migrateEvidenceSchema(sessionRuntimeEvidence.migrateAuthority, 'session_runtime_authority_observations');
`;

  const valid = writeAuthorityPinFixture(derivedTargetFixture, pin.target);
  assert.deepEqual(evaluatePins([pin], valid).failures, [], 'a derived target is valid');

  const invalidRegistration = writeAuthorityPinFixture(
    derivedTargetFixture.replace('20: migrateToV20', '21: migrateToV21'), pin.target,
  );
  assert.ok(
    evaluatePins([pin], invalidRegistration).failures.some(({ pattern }) => pattern === registrationPattern),
    'the canonical v20 registration remains required',
  );

  const missingSchema = writeAuthorityPinFixture(
    derivedTargetFixture.replace("migrateEvidenceSchema(sessionRuntimeEvidence.migrateAuthority, 'session_runtime_authority_observations');\n", ''), pin.target,
  );
  assert.ok(
    evaluatePins([pin], missingSchema).failures.some(({ pattern }) => pattern === authoritySchemaPattern),
    'the authority evidence schema migration remains required',
  );
});

// --- deny-term refs: the name/hash forms, the rename transition and reviewTerms -------------
//
// The deny-term tests never spell a real term: the terms a pin hides are exactly what must not
// appear in an exported manifest, and this file is exported too. Every label below is neutral, and
// the routing config is injected through resolveDenyTermRefs's second argument -- a synthetic
// config, so the tests read no real routing.json term.
function syntheticRouting(terms) {
  return { denyTerms: terms };
}

test('a deny-term ref resolves by term name and by sha256(name)[:8]', () => {
  const routing = syntheticRouting({
    widget: [{ name: 'widget-0', re: 'widget-zero' }, { name: 'widget-1', re: 'widget-one' }],
  });
  assert.deepEqual(resolveDenyTermRefs(['widget:widget-1'], routing), [{ ref: 'widget:widget-1', source: 'widget-one' }]);
  const hashed = `widget:${termHash('widget-1')}`;
  assert.deepEqual(resolveDenyTermRefs([hashed], routing), [{ ref: hashed, source: 'widget-one' }]);
 // A ref is exact and class-scoped: the same name under another class, and a hash that names no
 // term in its own class, are both unresolvable rather than widened to the class.
  assert.throws(() => resolveDenyTermRefs(['gadget:widget-1'], routing), /resolves to no term/);
  assert.throws(() => resolveDenyTermRefs(['widget:deadbeef'], routing), /resolves to no term/);
});

test('a hash ref still resolves after a rename through formerNameSha8', () => {
  const oldHash = termHash('widget-0');
 // The batch-9-shaped rename: the term's name changed (widget-0 -> company-9), its old hash is
 // carried in formerNameSha8 so the pins written before the rename keep resolving.
  const renamed = syntheticRouting({ widget: [{ name: 'company-9', re: 'renamed-term', formerNameSha8: [oldHash] }] });
  assert.deepEqual(resolveDenyTermRefs([`widget:${oldHash}`], renamed), [{ ref: `widget:${oldHash}`, source: 'renamed-term' }]);
  assert.deepEqual(resolveDenyTermRefs(['widget:company-9'], renamed), [{ ref: 'widget:company-9', source: 'renamed-term' }]);
 // Only the HASH transitions: the old name was never a key, and an unrelated hash is unaffected.
  assert.throws(() => resolveDenyTermRefs(['widget:widget-0'], renamed), /resolves to no term/);
  assert.throws(() => resolveDenyTermRefs([`widget:${termHash('widget-1')}`], renamed), /resolves to no term/);
});

test('formerNameSha8 is validated: an array of 8-lowercase-hex sha256 prefixes', () => {
  const withFormer = (formerNameSha8) => syntheticRouting({ widget: [{ name: 'widget-2', re: 'x', formerNameSha8 }] });
  const want = /formerNameSha8 must be an array of 8-lowercase-hex sha256 prefixes/;
  for (const value of ['deadbeef', ['DEADBEEF'], ['deadbee'], ['deadbeef', 7], [null], {}, ['deadbeef', 'not-hex!!']]) {
    assert.throws(() => resolveDenyTermRefs(['widget:widget-2'], withFormer(value)), want, JSON.stringify(value));
  }
  assert.deepEqual(resolveDenyTermRefs(['widget:widget-2'], withFormer(['deadbeef'])), [
    { ref: 'widget:widget-2', source: 'x' },
  ], 'a valid former-hash list resolves the term by name as well');
});

test('a term moved from denyTerms into privacy.reviewTerms keeps its pins resolvable', () => {
  const routing = {
    denyTerms: { widget: [{ name: 'widget-0', re: 'widget-zero' }] },
 // batch 9 moves company-4 out of denyTerms; a reviewTerms entry carries its own class.
    privacy: { reviewTerms: [{ class: 'company', name: 'company-4', re: 'reviewed-term' }] },
  };
  assert.deepEqual(resolveDenyTermRefs(['company:company-4'], routing), [{ ref: 'company:company-4', source: 'reviewed-term' }]);
  const hashed = `company:${termHash('company-4')}`;
  assert.deepEqual(resolveDenyTermRefs([hashed], routing), [{ ref: hashed, source: 'reviewed-term' }]);
 // The class still comes from the entry, not from the reviewTerms list position.
  assert.throws(() => resolveDenyTermRefs(['owner:company-4'], routing), /resolves to no term/);
  assert.throws(() => resolveDenyTermRefs(['company:widget-0'], routing), /resolves to no term/);
});

test('an 8-hex-looking name is read as the hash form, never as a name', () => {
 // The documented ambiguity (tools/source-pin-lint.js's header comment): an 8-lowercase-hex tail is
 // ALWAYS the hash form, so a term literally named `deadbeef` has no name key and is reachable by
 // its hash only -- the resolution never depends on which keys the table happens to hold.
  const routing = syntheticRouting({ widget: [{ name: 'deadbeef', re: 'hex-named-term' }] });
  assert.throws(() => resolveDenyTermRefs(['widget:deadbeef'], routing), /resolves to no term/);
  assert.deepEqual(resolveDenyTermRefs([`widget:${termHash('deadbeef')}`], routing), [
    { ref: `widget:${termHash('deadbeef')}`, source: 'hex-named-term' },
  ]);
});

test('a name that is no ref-legal label is reachable by hash only', () => {
  const routing = syntheticRouting({ widget: [{ name: 'dd.example.net', re: 'dotted-term' }] });
  const hashed = `widget:${termHash('dd.example.net')}`;
  assert.deepEqual(resolveDenyTermRefs([hashed], routing), [{ ref: hashed, source: 'dotted-term' }]);
  assert.throws(() => resolveDenyTermRefs(['widget:dd.example.net'], routing), /malformed deny-term ref/);
});

test('a malformed ref is a hard failure naming both accepted spellings', () => {
  const routing = syntheticRouting({ widget: [{ name: 'widget-0', re: 'widget-zero' }] });
 // assert.throws matches this against `String(error)` ("Error: <message>"), hence no `^` anchor.
  const want = /malformed deny-term ref .* \(want <class>:<sha256\(term name\)\[:8\]> or <class>:<term name>\)$/;
  for (const ref of ['', 'widget', 'widget-0', 'widget:', ':widget-0', 'widget:widget_0', 'widget:widget-0:x', 'widget:Widget-0', 'widget:widget 0', 42, null, undefined]) {
    assert.throws(() => resolveDenyTermRefs([ref], routing), want, JSON.stringify(ref));
  }
  assert.equal(resolveDenyTermRefs([], routing).length, 0, 'an absent ref list stays empty');
  assert.equal(resolveDenyTermRefs(undefined, routing).length, 0, 'no mustNotDenyTerms is not an error');
});

test('the lint exits 2 on an unresolvable and on a malformed deny-term ref', (t) => {
  if (!fs.existsSync(ROUTING)) return t.skip(ROUTING_SKIP);
  const { tmpRoot, lintDir } = makeTempProject();
  try {
    writePins(lintDir, [
      { id: 'p8', target: 'target-a.js', raw: true, mustNotDenyTerms: ['company:nonexistent-term-9'], why: 'n/a', from: 'test' },
    ]);
    const unresolved = run(['--config', path.join(lintDir, 'source-pins.json')]);
    assert.equal(unresolved.status, 2, unresolved.stderr);
    assert.match(unresolved.stderr, /FAIL p8 target-a\.js: deny-term ref company:nonexistent-term-9 resolves to no term/);

    writePins(lintDir, [
      { id: 'p9', target: 'target-a.js', raw: true, mustNotDenyTerms: ['company:company_9'], why: 'n/a', from: 'test' },
    ]);
    const malformed = run(['--config', path.join(lintDir, 'source-pins.json')]);
    assert.equal(malformed.status, 2, malformed.stderr);
    assert.match(malformed.stderr,
      /FAIL p9 target-a\.js: malformed deny-term ref "company:company_9" \(want <class>:<sha256\(term name\)\[:8\]> or <class>:<term name>\)/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('the committed manifests\' deny-term refs all resolve against the real routing table', (t) => {
  if (!fs.existsSync(ROUTING)) return t.skip(ROUTING_SKIP);
  const refs = [...new Set(JSON.parse(fs.readFileSync(CTM_PIN_CONFIG, 'utf8')).pins
    .flatMap((pin) => pin.mustNotDenyTerms || []))];
  assert.ok(refs.length > 0, 'the committed manifest has deny-term refs to resolve');
  assert.doesNotThrow(() => resolveDenyTermRefs(refs));
});

// --- formerNameSha8 is a transition, not a permanent alias --------
const transitionWarning = (className, name, hash) => `[source-pin] warning: routing.json ${className} ${name}: `
  + `formerNameSha8 ${hash} is no longer referenced by any pin in this manifest -- remove it (transition cleanup)`;

test('only a formerNameSha8 alias no pin names is warned about', () => {
  const { tmpRoot } = makeTempProject();
  try {
    const referenced = termHash('widget-0');
    const spent = termHash('widget-1');
    const routing = {
      denyTerms: { widget: [{ name: 'company-9', re: 'renamed-term', formerNameSha8: [referenced, spent] }] },
    };
    const pins = [{ id: 'w1', target: 'target-a.js', raw: true, mustNotDenyTerms: [`widget:${referenced}`] }];
    const { failures, warnings } = evaluatePins(pins, tmpRoot, { routing });
    assert.deepEqual(failures, [], 'a spent alias is never a failure');
    assert.deepEqual(warnings, [transitionWarning('widget', 'company-9', spent)]);

 // The alias is judged by the REF alone: naming the term by its new name resolves the same
 // term, but it is not the old hash the transition exists for.
    const byName = evaluatePins([{ id: 'w2', target: 'target-a.js', raw: true, mustNotDenyTerms: ['widget:company-9'] }], tmpRoot, { routing });
    assert.deepEqual(byName.warnings, [
      transitionWarning('widget', 'company-9', referenced),
      transitionWarning('widget', 'company-9', spent),
    ]);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('a hash ref resolving through formerNameSha8 warns nothing', () => {
  const { tmpRoot, lintDir } = makeTempProject();
  try {
    const oldHash = termHash('widget-0');
    const routingPath = writeRouting(tmpRoot, {
      denyTerms: { widget: [{ name: 'company-9', re: 'renamed-term', formerNameSha8: [oldHash] }] },
    });
    const configPath = writePins(lintDir, [
      { id: 'w3', target: 'target-a.js', raw: true, mustNotDenyTerms: [`widget:${oldHash}`], why: 'n/a', from: 'test' },
    ]);
    const result = run(['--config', configPath, '--routing', routingPath]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '', 'a pin that names the alias is not a warning');
    assert.match(result.stdout, /ok \(1 pins over 1 targets\)/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('a formerNameSha8 no pin references warns exactly once and still exits 0', () => {
  const { tmpRoot, lintDir } = makeTempProject();
  try {
    const oldHash = termHash('widget-0');
    const routingPath = writeRouting(tmpRoot, {
      denyTerms: { widget: [{ name: 'company-9', re: 'renamed-term', formerNameSha8: [oldHash] }] },
    });
    const configPath = writePins(lintDir, [
      { id: 'w4', target: 'target-a.js', raw: true, mustNotDenyTerms: ['widget:company-9'], why: 'n/a', from: 'test' },
      { id: 'w5', target: 'target-b.js', raw: true, mustNotDenyTerms: ['widget:company-9'], why: 'n/a', from: 'test' },
    ]);
    const result = run(['--config', configPath, '--routing', routingPath]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stderr.split('\n').filter((line) => line.startsWith('[source-pin] warning:')),
      [transitionWarning('widget', 'company-9', oldHash)]);
    assert.match(result.stdout, /ok \(2 pins over 2 targets\)/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('exportRoutedAway: a missing plain target is skipped only when the pin opts in', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'source-pin-routed-away-'));
  try {
    const flagged = { id: 'routed-away', target: 'absent-config.json', raw: true, must: ['x'], exportRoutedAway: true };
    const plain = { id: 'plain-missing', target: 'absent-config.json', raw: true, must: ['x'] };

    const withFlag = evaluatePins([flagged], root);
    assert.deepEqual(withFlag.failures, [], 'an opted-in pin on a missing target is not a failure');
    assert.deepEqual(withFlag.skipped.map(({ pin, kind }) => [pin.id, kind]), [['routed-away', 'export-routed-away']]);

    const withoutFlag = evaluatePins([plain], root);
    assert.deepEqual(withoutFlag.failures.map(({ pin, kind }) => [pin.id, kind]), [['plain-missing', 'missing-target']]);
    assert.deepEqual(withoutFlag.skipped, []);

    // The flag never hides a PRESENT target: its assertions are judged as usual.
    fs.writeFileSync(path.join(root, 'absent-config.json'), 'no match here\n');
    const present = evaluatePins([flagged], root);
    assert.deepEqual(present.failures.map(({ kind }) => kind), ['must-missing']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
