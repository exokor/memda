'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { requireClosure } = require('../../helpers/fixture-tree');



function writeTree(dir, files) {
  for (const [rel, text] of Object.entries(files)) {
    const target = path.join(dir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
}

// Verify's third stage materialises the TARGET revision with `git checkout-index -a`, so the
// fixture has to be a real (throwaway) repository. Nothing is committed here unless a test asks.
function git(cwd, ...args) {
  return S.spawnSync('git', args, { cwd, encoding: 'utf8' });
}

// A copied tools CLI resolves its parser install from its own tree root: tools/lib/a4-virtual.js loads
// `acorn` / `eslint-visitor-keys` through fixed relative specifiers (`<repo root>/node_modules/...`,
// never NODE_PATH) and proves each one against `<repo root>/package-lock.json`. The fixture borrows
// the checkout's install through one read-only symlink -- the same move the real verifier makes for a
// materialised copy (tools/split-file/verify.js linkNodeModules) -- and never copies a package.
function linkFixtureDependencies(dir, files) {
  if (!Object.hasOwn(files, 'package-lock.json')) return;
  const source = path.join(S.ROOT, 'node_modules');
  if (!fs.existsSync(source) || fs.existsSync(path.join(dir, 'node_modules'))) return;
  fs.symlinkSync(source, path.join(dir, 'node_modules'), 'dir');
}

function initGit(dir) {
  const result = git(dir, 'init', '-q');
  assert.equal(result.status, 0, result.stderr);
 // The borrowed dependency link is not fixture source; keep it out of the index so the staged
 // inventory stays exactly the copied tree the ledger admits.
  fs.appendFileSync(path.join(dir, '.git', 'info', 'exclude'), '/node_modules\n');
  const added = git(dir, 'add', '-A');
  assert.equal(added.status, 0, added.stderr);
  return dir;
}

function makeRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'split-file-ledgers-'));
  writeTree(dir, files);
  linkFixtureDependencies(dir, files);
  return initGit(dir);
}

function readFile(dir, rel) {
  return fs.readFileSync(path.join(dir, rel), 'utf8');
}

function treeOf(dir) {
  return (rel) => {
    try {
      return fs.readFileSync(path.join(dir, rel), 'utf8');
    } catch {
      return null; /* expected: a path the revision does not hold is a MISSING verdict, not a crash */
    }
  };
}

function runLedgers(repo, extra = {}) {
  return S.applyLedgers({ plan: S.PLAN, manifest: S.MANIFEST, repoRoot: repo, countBaselineLints: S.COUNT_LINTS, ...extra });
}

// tools/test-hygiene-lint.js `keyOf`: sha1 of the trimmed line text, first 10 hex.
function hygieneKey(file, text) {
  return `${file}#${crypto.createHash('sha1').update(text.trim()).digest('hex').slice(0, 10)}`;
}

// The entry file is ABSENT (the split deletes it); the three fragments and one unrelated sibling are
// present.
function testSplitFiles(extra = {}) {
  return {
    [S.TEST_FRAGMENT_01]: S.FRAGMENT_01,
    [S.TEST_FRAGMENT_02]: S.FRAGMENT_02,
    [S.TEST_FRAGMENT_03]: S.FRAGMENT_03,
    [S.TEST_OTHER]: "'use strict';\n",
    ...extra,
  };
}

function runTestLedgers(repo, extra = {}) {
  return S.applyLedgers({
    plan: S.TEST_PLAN, manifest: S.TEST_MANIFEST, repoRoot: repo, countBaselineLints: [], ...extra,
  });
}

function sharedSplitFiles(extra = {}) {
  return {
    [S.SHARED_ENTRY]: S.SHARED_ENTRY_TEXT,
    [S.SHARED_STATE]: "'use strict';\nmodule.exports = Object.create(null);\n",
    [S.SHARED_PART_01]: "'use strict';\n\nfunction widgetRender(payload) {\n  return payload.length;\n}\n\nmodule.exports = { widgetRender };\n",
    [S.SHARED_INIT_01]: S.SHARED_INIT_01_TEXT,
    [S.SHARED_INIT_02]: S.SHARED_INIT_02_TEXT,
    [S.SHARED_INIT_03]: S.SHARED_INIT_03_TEXT,
    [S.COUNT_LEDGER]: `${JSON.stringify({ ceilings: { tests: 10, 'tests-integration': 5 }, glob: '*.test.js' }, null, 2)}\n`,
    [S.QUARANTINE]: `${JSON.stringify({ entries: [
      { file: 'tests/widget.test.js', test: 'widgetRender joins ids', evidence: 'fixture', owner: 'fixture', created: '2026-11-01', expires: '2026-12-01' },
    ] }, null, 2)}\n`,
    ...extra,
  };
}

function dynamicRequiresText(site) {
  return `${JSON.stringify({ version: 1, sites: [site, S.UNRELATED_SITE] }, null, 2)}\n`;
}

function runSharedLedgers(repo, extra = {}) {
  return S.applyLedgers({ plan: S.SHARED_PLAN, manifest: S.SHARED_MANIFEST, repoRoot: repo, countBaselineLints: [], ...extra });
}
exports.writeTree = writeTree;
exports.git = git;
exports.initGit = initGit;
exports.makeRepo = makeRepo;
exports.readFile = readFile;
exports.treeOf = treeOf;
exports.runLedgers = runLedgers;
exports.hygieneKey = hygieneKey;
exports.testSplitFiles = testSplitFiles;
exports.runTestLedgers = runTestLedgers;
exports.sharedSplitFiles = sharedSplitFiles;
exports.dynamicRequiresText = dynamicRequiresText;
exports.runSharedLedgers = runSharedLedgers;

// A complete, small target for the existing scalar/batch ledger proof APIs. Each original,
// plan and manifest has its own binding; the closure CLI below is copied byte-for-byte, never stubbed.
function repeatedLedgerFixture(stabilization) {
  const json = value => JSON.stringify(value, null, 2) + '\n';
  const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
  const registryRel = 'release/ownership-registry.json';
  const policyRel = `${require('../../../tools/lib-repo-layout').projectDirs(S.ROOT)['create-memda']}/lib/runtime-closure-policy.json`;
  const rebindRel = path.relative(S.ROOT, require('../../../packages/shared/repo-root').binScript('closure-policy-rebind.js', S.ROOT, { root: S.ROOT })).split(path.sep).join('/');
  const pluginRel = `${require('../../../tools/lib-repo-layout').projectDirs(S.ROOT)['memda']}/adapters/batch.plugin.json`;
  const ctm = require('../../../tools/lib-repo-layout').projectDirs(S.ROOT).ctm;
  const shared = require('../../../tools/lib-repo-layout').projectDirs(S.ROOT)['shared-storage'];
  const sibling = `${ctm}/bin/aaa-batch-flags.js`;
  const flag = 'const shared = process.env.CTM_BATCH_SHARED;\n';
  const common = {
    'package.json': json({ name: 'ledger-owner-fixture', memdaRuntime: { schemaVersion: 1, role: 'source' } }),
    [rebindRel]: fs.readFileSync(path.join(S.ROOT, rebindRel), 'utf8'),
    [sibling]: flag,
    [`${shared}/batch-constant.js`]: 'module.exports = 7;\n',
    'scripts/batch-bound.cjs': 'module.exports = "outside discovery roots";\n',
    [pluginRel]: json({ id: 'batch-fixture', enabled: true }),
  };
  const parentFiles = { ...common }, targetFiles = { ...common };
  const splits = ['one', 'two', 'three'].map((name, index) => {
    const entry = `${ctm}/lib/batch-${name}.js`;
    const layout = entry.replace(/\.js$/, '');
    const moved = `${layout}/init/01.js`;
    const originalSource = `'use strict';\n${flag}setTimeout(() => { console.log('${name}'); }, 30000);\nmodule.exports = shared;\n`;
    const { buildModelFor, emitCjs } = require('../../../tools/split-file/emit-cjs');
    const model = buildModelFor(originalSource, entry);
    const plan = require('../../../tools/split-file/plan').plan(model, { entry, sourceSha256: sha(originalSource), layoutDir: layout });
    plan.date = '2026-11-11';
    const planRaw = json(plan);
    const emitted = emitCjs({ source: originalSource, model, plan, planSha256: sha(planRaw) });
    const manifest = emitted.manifest;
    const slug = entry.replace(/\//g, '-');
    const planRel = `lint/split-plans/${slug.replace(/\.js$/, '')}.json`;
    const manifestRel = `lint/split-manifests/${slug}.json`;
    parentFiles[entry] = originalSource;
    for (const [file, text] of emitted.files) targetFiles[file] = text;
    for (const files of [parentFiles, targetFiles]) {
      files[planRel] = planRaw;
      files[manifestRel] = json(manifest);
    }
    const originalSurfaces = stabilization.scanSourceFile(originalSource, entry, { repoRoot: S.ROOT });
    assert.equal(originalSurfaces.length, 2, 'each real original scan has a shared flag and a timer');
    const timer = originalSurfaces.find(row => row.kind === 'recovery-timer');
    assert.ok(timer);
    return { plan, manifest, originalSource, moved, timer, planRel, manifestRel, index };
  });
  const owner = (authority) => ({ capabilityId: 'batch-fixture', refactorRequirement: 'RR-5', authority,
    contractScenarios: ['batch-fixture-contract'], transition: { mode: 'consolidate', target: sibling, evidence: 'preserve reviewed batch ownership' } });
  const feature = stabilization.scanSourceFile(flag, sibling, { repoRoot: S.ROOT })[0];
  assert.equal(feature.kind, 'feature-flag');
  const registry = { schemaVersion: 1, sourceAnchor: '1'.repeat(40), policy: 'preserve batch policy',
    kinds: ['feature-flag', 'recovery-timer'], families: [
      { id: 'ctm-feature-flags', kind: 'feature-flag', ...owner('shared sibling owner'), fingerprints: [feature.fingerprint] },
      { id: 'ctm-recovery-timers', kind: 'recovery-timer', ...owner('grandfathered timer owner'), fingerprints: [splits[0].timer.fingerprint] },
    ], registrations: splits.slice(1).map(item => ({ ...item.timer, ...owner(`timer owner ${item.index}`) })) };
  const bindings = [...splits.map(item => item.plan.entry), sibling,
    'scripts/batch-bound.cjs', pluginRel].sort((a, b) => a.localeCompare(b));
  const policy = { schemaVersion: 1, sourceBindings: Object.fromEntries(bindings.map(rel => [rel, sha(parentFiles[rel])])), dynamicSites: [] };
  for (const files of [parentFiles, targetFiles]) {
    files[registryRel] = json(registry);
    files[policyRel] = json(policy);
  }
  const capabilities = { capabilities: [{ id: 'batch-fixture' }] };
  const contracts = { scenarios: [{ id: 'batch-fixture-contract', capabilityIds: ['batch-fixture'] }] };
  const originalSurfaces = [...new Map(splits.flatMap(item => stabilization.scanSourceFile(item.originalSource, item.plan.entry, { repoRoot: S.ROOT }))
    .map(row => [row.fingerprint, row])).values()];
  assert.equal(stabilization.validateOwnershipRegistry({ registry, surfaces: originalSurfaces, capabilities, contracts }).ok, true);
  return { parentFiles, targetFiles, splits, registryRel, policyRel, rebindRel, sibling, feature, registry,
    shared, bindings, capabilities, contracts, executable: [rebindRel, 'scripts/batch-bound.cjs', splits[0].plan.entry] };
}

// Capture the entire materialized regular-file tree (including unchanged bytes and executable modes),
// not just candidateLedgers(). Dependency symlinks and Git internals are owned by the existing fixture.
function ledgerTreeSnapshot(root, dir = root, result = {}) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    const rel = path.relative(root, full).split(path.sep).join('/');
    if (entry.isDirectory()) ledgerTreeSnapshot(root, full, result);
    else if (entry.isSymbolicLink()) result[rel] = { link: fs.readlinkSync(full) };
    else result[rel] = { bytes: fs.readFileSync(full).toString('hex'), mode: fs.statSync(full).mode & 0o777 };
  }
  return result;
}

// Private Module instances use the real CommonJS compiler and unchanged production source. Only the
// two dependency imports below are wrapped; no require.cache entry or global/prototype is replaced.
function ledgerWorkProbe() {
  const { Module, createRequire } = require('node:module');
  const childProcess = require('node:child_process');
  const children = [], applications = [], events = [];
  const load = (rel, overrides) => {
    const filename = path.join(S.ROOT, rel);
    const nativeRequire = createRequire(filename);
    const loaded = new Module(filename, module);
    loaded.filename = filename;
    loaded.require = id => Object.prototype.hasOwnProperty.call(overrides, id) ? overrides[id] : nativeRequire(id);
    loaded._compile(fs.readFileSync(filename, 'utf8'), filename);
    return loaded.exports;
  };
  const ledgers = load('tools/split-file/ledgers.js', {
    'node:child_process': { ...childProcess, spawnSync(command, args, options) {
      const result = childProcess.spawnSync(command, args, options);
      if (args[0] === path.join(options.cwd, require('../../../packages/shared/repo-root').binDirName(S.ROOT, { root: S.ROOT }), 'closure-policy-rebind.js')) {
        children.push({ command, args: [...args], status: result.status, error: result.error,
          stdout: result.stdout, stderr: result.stderr });
      }
      return result;
    } },
  });
  const observedLedgers = { ...ledgers, applyLedgers(options) {
      const result = ledgers.applyLedgers(options);
      applications.push({ entry: options.plan.entry, result, tree: ledgerTreeSnapshot(options.repoRoot) });
      return result;
    } };
  const verify = load('tools/split-file/verify.js', {
    './ledgers.js': observedLedgers,
  });
  const channel = require('node:diagnostics_channel').channel('ctm.split-ledgers');
  const observe = event => events.push({ ...event });
  return { applyLedgers(options) {
    channel.subscribe(observe);
    try { return observedLedgers.applyLedgers(options); }
    finally { channel.unsubscribe(observe); }
  }, verifyLedgers(options) {
    channel.subscribe(observe);
    try { return verify.verifyLedgers(options); }
    finally { channel.unsubscribe(observe); }
  }, children, applications, events };
}

exports.repeatedLedgerFixture = repeatedLedgerFixture;
exports.ledgerTreeSnapshot = ledgerTreeSnapshot;
exports.ledgerWorkProbe = ledgerWorkProbe;

function applyRepeatedLedgerFixture(repo, fixture, stabilization) {
  const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
  const records = [];
  const registry = structuredClone(fixture.registry);
  for (const [index, item] of fixture.splits.entries()) {
    const beforeRegistry = readFile(repo, fixture.registryRel);
    const result = S.applyLedgers({ ...item, repoRoot: repo, countBaselineLints: [] });
    assert.deepEqual(result, { edits: [
      { path: fixture.policyRel, action: `L-8b ${item.manifest.files.length - 1} source binding(s) for the emitted files` },
      { path: fixture.policyRel, action: 'L-8 regenerated the closure policy digests (tools/closure-policy-rebind.js)' },
      { path: fixture.registryRel, action: `L-9 append 1 ownership registration(s), remove ${index ? 1 : 0} obsolete entry row(s) and ${index ? 0 : 1} original grandfathered key(s)` },
    ], manual: [], failures: [] });
    const policy = JSON.parse(readFile(repo, fixture.policyRel));
    const keys = [...fixture.bindings, ...fixture.splits.slice(0, index + 1)
      .flatMap(split => split.manifest.files.filter(file => file !== split.plan.entry))]
      .sort((a, b) => a.localeCompare(b));
    assert.deepEqual(policy, { schemaVersion: 1,
      sourceBindings: Object.fromEntries(keys.map(rel => [rel, sha(fs.readFileSync(path.join(repo, rel)))])), dynamicSites: [] },
    'the real canonical child hashes current bindings, including JSON and a source outside the stabilization roots');
    const template = index ? fixture.registry.registrations[index - 1] : fixture.registry.families[1];
    const moved = stabilization.scanSourceFile(readFile(repo, item.moved), item.moved, { repoRoot: repo })
      .find(row => row.kind === 'recovery-timer');
    assert.ok(moved);
    registry.families[1].fingerprints = [];
    registry.registrations = registry.registrations.filter(row => row.fingerprint !== item.timer.fingerprint);
    registry.registrations.push({ fingerprint: moved.fingerprint, kind: moved.kind, locator: moved.locator,
      capabilityId: template.capabilityId, refactorRequirement: template.refactorRequirement, authority: template.authority,
      contractScenarios: [...template.contractScenarios], transition: { ...template.transition } });
    registry.registrations.sort((a, b) => String(a.fingerprint).localeCompare(String(b.fingerprint)));
    assert.equal(readFile(repo, fixture.registryRel), JSON.stringify(registry, null, 2) + '\n',
      'each scalar pass removes only its original ownership and preserves current peer/sibling policy bytes');
    records.push({ entry: item.plan.entry, result, beforeRegistry, policy,
      tree: ledgerTreeSnapshot(repo) });
  }
  return records;
}

exports.applyRepeatedLedgerFixture = applyRepeatedLedgerFixture;

// Unit-level lifetime controls still obtain authority through the real full Git materializer.
// The full family parity case above separately drives every real handler via applyLedgers/verifyLedgers.
function createLedgerLifetime(fixture) {
  const sourceView = require('../../../tools/split-file/ledger-source-view');
  const channel = require('node:diagnostics_channel').channel('ctm.split-ledgers');
  const repo = makeRepo(fixture.targetFiles);
  const events = [];
  const observe = event => events.push({ ...event });
  let target, context, index = -1;
  channel.subscribe(observe);
  try {
    for (const [rel, destination] of Object.entries(fixture.links || {})) fs.symlinkSync(destination, path.join(repo, rel));
    const added = git(repo, 'add', '-A');
    assert.equal(added.status, 0, added.stderr);
    target = sourceView.materializeLedgerTarget({ cwd: repo, staged: true });
 // `git checkout-index` carries no untracked dependency namespace, so the materialised target gets
 // the checkout's install linked in beside it -- the same step the real verifier performs, and the
 // one the target admits as a dependency record rather than source authority.
    linkFixtureDependencies(target.root, fixture.targetFiles);
    for (const rel of S.candidateLedgers()) {
      if (Object.hasOwn(fixture.parentFiles, rel)) target.seed(rel, fixture.parentFiles[rel]);
    }
  } catch (error) {
    channel.unsubscribe(observe);
    if (target) { target.close(); fs.rmSync(target.root, { recursive: true, force: true }); }
    fs.rmSync(repo, { recursive: true, force: true });
    throw error;
  }
  return { target, repo, events, sourceView,
    prepare(adapters = []) { return target.prepare(fixture.splits, adapters); },
    enter(next = index + 1) {
      if (context) target.leave(context);
      index = next;
      context = { writeRoot: target.root, entry: fixture.splits[index].plan.entry };
      sourceView.bindLedgerTarget(target, context, fixture.splits[index]);
      return context;
    },
    finish() {
      if (context) { target.leave(context); context = null; }
      for (let next = index + 1; next < fixture.splits.length; next += 1) {
        const ctx = { writeRoot: target.root, entry: fixture.splits[next].plan.entry };
        sourceView.bindLedgerTarget(target, ctx, fixture.splits[next]);
        target.leave(ctx);
      }
      target.finish();
    },
    dispose() {
      channel.unsubscribe(observe);
      target.close();
      fs.rmSync(target.root, { recursive: true, force: true });
      fs.rmSync(repo, { recursive: true, force: true });
    },
  };
}

exports.createLedgerLifetime = createLedgerLifetime;

// The ordinary fourteen-adapter inventory is used unchanged. Only the two DDL adapters have
// executable scripts in this bounded fixture; their real static closure is copied byte-for-byte.
function defaultCountLedgerFixture() {
  const fixture = repeatedLedgerFixture(require('../../../tools/stabilization-lint'));
  const ctm = require('../../../tools/lib-repo-layout').projectDirs(S.ROOT).ctm;
  const configRel = `${ctm}/lint/ddl-outside-runner.config.json`;
  const baselineRel = `${ctm}/lint/ddl-outside-runner-baseline.json`;
  const memdaConfigRel = `${require('../../../tools/lib-repo-layout').projectDirs(S.ROOT)['memda']}/lint/ddl-outside-runner.config.json`;
  const memdaBaselineRel = `${require('../../../tools/lib-repo-layout').projectDirs(S.ROOT)['memda']}/lint/ddl-outside-runner-baseline.json`;
  const scriptRel = 'tools/ddl-outside-runner-lint.js';
  const transitiveRel = 'packages/shared/conversation-provenance.js';
 // Read the adapter's real relative-require closure from the tree instead of re-listing it by hand,
 // so a module the copied CLI grows (tools/lib/a4-virtual.js, its logical-source read) travels with it.
 // `package-lock.json` is not part of that closure: it is the pin tools/lib/a4-virtual.js proves the
 // borrowed parser install against, so the copied tree must carry it too.
  const sources = [...requireClosure(S.ROOT, [scriptRel]), 'package-lock.json'];
  for (const rel of [...sources, configRel, memdaConfigRel]) {
    const text = readFile(S.ROOT, rel);
    fixture.parentFiles[rel] = fixture.targetFiles[rel] = text;
  }
  const parent = JSON.parse(fixture.parentFiles[configRel]);
  parent.sanctioned.push('lib/batch-seeded-metadata.js');
  parent._sanctioned_notes['lib/batch-seeded-metadata.js'] = 'reviewed parent-only ordered data';
  fixture.parentFiles[configRel] = JSON.stringify(parent, null, 2) + '\n';
  for (const files of [fixture.parentFiles, fixture.targetFiles]) {
    files[baselineRel] = JSON.stringify({ version: 1, files: Object.fromEntries(fixture.splits
      .map(item => [path.posix.relative(ctm, item.plan.entry), 1])) }, null, 2) + '\n';
    files[memdaBaselineRel] = JSON.stringify({ version: 1, files: Object.fromEntries(fixture.splits
      .map(item => [item.plan.entry, 1])) }, null, 2) + '\n';
    const policy = JSON.parse(files[fixture.policyRel]);
    policy.sourceBindings[baselineRel] = crypto.createHash('sha256').update(files[baselineRel]).digest('hex');
    files[fixture.policyRel] = JSON.stringify(policy, null, 2) + '\n';
  }
  fixture.bindings.push(baselineRel);
  fixture.count = { ctm, configRel, baselineRel, memdaConfigRel, memdaBaselineRel, scriptRel, transitiveRel };
  return fixture;
}

function resetLedgerParents(root, fixture) {
  for (const rel of S.candidateLedgers()) {
    if (Object.hasOwn(fixture.parentFiles, rel)) writeTree(root, { [rel]: fixture.parentFiles[rel] });
  }
}

// This is the actual exported handler with the same default list and normal spawn options;
// executable, argv, config and outputs are never replaced.
function runDefaultCountPass(root, fixture, index, lifetime = null) {
  const item = fixture.splits[index];
  const context = lifetime ? lifetime.enter(index) : {};
  const calls = [];
  Object.assign(context, { root, writeRoot: root, entry: item.plan.entry, layoutDir: item.plan.layout.dir,
    batchPlans: fixture.splits.map(row => row.plan), countBaselineLints: null, verifyMode: true,
    edits: [], manual: [], failures: [],
    readJson(rel) {
      try { return { value: JSON.parse(readFile(root, rel)) }; }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    },
    run(command, args, options) {
      const actualOptions = { ...options, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 };
      const result = lifetime ? lifetime.target.run(context, command, args, actualOptions)
        : S.spawnSync(command, args, actualOptions);
      calls.push({ command, args, cwd: options.cwd, status: result.status, signal: result.signal,
        stdout: result.stdout, stderr: result.stderr, error: result.error?.code });
      return result;
    },
  });
  require('../../../tools/split-file/ledgers-count').applyCountBaselines(context);
  return { calls, result: { edits: context.edits, manual: context.manual, failures: context.failures } };
}

function knownDdlInvocation(root, fixture, index = 0) {
  const { ctm, scriptRel, configRel } = fixture.count;
  const { entry, layout } = fixture.splits[index].plan;
  const entryRel = path.posix.relative(ctm, entry), layoutRel = path.posix.relative(ctm, layout.dir);
  return { command: process.execPath,
    args: [path.join(root, scriptRel), '--config', path.join(root, configRel), '--relocate-baseline',
      `${entryRel}=${layoutRel}/parts,${layoutRel}/init`],
    options: { cwd: path.join(root, ctm), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 } };
}

exports.defaultCountLedgerFixture = defaultCountLedgerFixture;
exports.resetLedgerParents = resetLedgerParents;
exports.runDefaultCountPass = runDefaultCountPass;
exports.knownDdlInvocation = knownDdlInvocation;

// Real canonical source/plan/emission: two native probes deliberately land in different parts,
// resetting the physical Database/ddl numbering while their original policies remain distinct.
function ownershipRelocationFixture({ typed = false, forwardedTyped = false, repeatedInitializers = false, sharedLineInitializers = false } = {}) {
  const stabilization = require('../../../tools/stabilization-lint');
  const { buildModelFor, emitCjs } = require('../../../tools/split-file/emit-cjs');
  const tooling = require('../../../packages/shared/repo-root').binDirName(S.ROOT, { root: S.ROOT });
  const ctm = require('../../../tools/lib-repo-layout').projectDirs(S.ROOT).ctm;
  const entry = `${tooling}/ownership-native.js`;
  const other = `${tooling}/ownership-other.js`;
  const accessor = `${ctm}/lib/env-flags.js`;
  const accessorRequest = '../' + accessor;
  const typedImport = `  const { strFlag: read } = require(${JSON.stringify(accessorRequest)});`;
 // For the forwardedTyped case: the accessor is imported ONCE at module scope, so every probe reads the flag
 // through a forwarded binding instead of its own local require.
  const forwardedImport = `const { strFlag: read } = require(${JSON.stringify(accessorRequest)});`;
  const originalSource = ["'use strict';",
    "const { spawnSync } = require('node:child_process');",
    ...(forwardedTyped ? [forwardedImport] : []),
    'function firstProbe() {',
    '  if (process.env.MEMDA_NOTARIZED_NODE) return null;',
    ...(typed && !forwardedTyped ? [typedImport] : []),
    ...(typed || forwardedTyped ? ["  if (read('CTM_L9_TYPED', '')) return null;"] : []),
    "  const db = new Database(':memory:');",
    "  db.exec('CREATE TABLE first_probe (id)');",
    '  return db;',
    '}',
    'function secondProbe() {',
    '  if (process.env.MEMDA_NOTARIZED_NODE) return null;',
    ...(typed && !forwardedTyped ? [typedImport] : []),
    ...(typed || forwardedTyped ? ["  if (read('CTM_L9_TYPED', '')) return null;"] : []),
    '  const script = `const db = new Database(":memory:");',
    'DROP TABLE first_probe;',
    'DROP TABLE second_probe;`;',
    '  return script;',
    '}',
    ...(repeatedInitializers ? ['setTimeout(() => {}, 30000);', 'setTimeout(() => {}, 30000);'] : []),
    ...(sharedLineInitializers ? ['setTimeout(() => {}, 30000); setTimeout(() => {}, 30000);'] : []),
    'module.exports = { firstProbe, secondProbe, spawnSync };', ''].join('\n');
  const model = buildModelFor(originalSource, entry);
  const plan = require('../../../tools/split-file/plan').plan(model, { entry, target: 9, cap: 1500,
    layoutDir: entry.replace(/\.js$/, ''),
    sourceSha256: crypto.createHash('sha256').update(originalSource).digest('hex') });
  const planRel = require('../../../tools/logical-source').planPathFor(entry);
  const emitted = emitCjs({ source: originalSource, model, plan,
    ...(forwardedTyped ? { planPath: planRel } : {}) });
  assert.equal(plan.parts.length, 2, 'the canonical planner separates the probe occurrences');
  const originalSurfaces = stabilization.scanSourceFile(originalSource, entry, { repoRoot: S.ROOT });
  const policy = id => ({ capabilityId: `capability-${id}`, refactorRequirement: `RR-${id}`,
    authority: `owner-${id}`, contractScenarios: [`contract-${id}`],
    transition: { mode: id % 2 ? 'migrate' : 'consolidate', target: `shared/owner-${id}.js`, evidence: `original site ${id}` } });
  const rows = originalSurfaces.filter(row => ['sqlite-writer', 'persistence-format'].includes(row.kind))
    .map((row, index) => ({ ...row, ...policy(index + 1) }));
  assert.equal(rows.length, 5);
  const otherSource = "setTimeout(() => {}, 30000);\n";
  const unrelated = { ...stabilization.scanSourceFile(otherSource, other, { repoRoot: S.ROOT })[0], ...policy(9) };
  const flag = originalSurfaces.find(row => row.locator === 'MEMDA_NOTARIZED_NODE');
  assert.ok(flag, 'the original scanner deduplicates the repeated global identity');
  const stable = { fingerprint: flag.fingerprint, kind: flag.kind, locator: flag.locator, ...policy(6) };
  const companions = originalSurfaces.filter(row => row.locator === 'CTM_L9_TYPED' || row.kind === 'recovery-timer')
    .map((row, index) => ({ fingerprint: row.fingerprint, kind: row.kind, locator: row.locator, ...policy(10 + index) }));
  const process = originalSurfaces.find(row => row.kind === 'process-role');
  const registry = { schemaVersion: 1, note: { preserve: ['unrelated metadata'] },
    families: [{ id: 'ctm-process-roles', kind: 'process-role', ...policy(8), fingerprints: [process.fingerprint] },
      { id: 'ctm-recovery-timers', kind: 'recovery-timer', ...policy(7), fingerprints: [unrelated.fingerprint] }],
    registrations: [unrelated, stable, ...rows, ...companions].reverse() };
  const registryRel = 'release/ownership-registry.json';
  const files = { ...Object.fromEntries(emitted.files), [other]: otherSource,
    ...(typed || forwardedTyped ? { [accessor]: readFile(S.ROOT, accessor) } : {}),
    ...(forwardedTyped ? { 'package.json': JSON.stringify({ private: true, memdaRuntime: {} }),
      [planRel]: JSON.stringify(plan),
      [`lint/split-manifests/${entry.replace(/\//g, '-')}.json`]: JSON.stringify(emitted.manifest) } : {}),
    [registryRel]: JSON.stringify(registry, null, 2) + '\n' };
  return { entry, plan, manifest: emitted.manifest, originalSource, rows, unrelated, stable, companions, registry, registryRel, files };
}

exports.ownershipRelocationFixture = ownershipRelocationFixture;

function ownershipProofContext(fixture, repo, extra = {}) {
  return { root: repo, writeRoot: repo, entry: fixture.entry, layoutDir: fixture.plan.layout.dir,
    kind: 'cjs', plan: fixture.plan, files: fixture.manifest.files, originalSource: fixture.originalSource,
    emitted: file => readFile(repo, file), ...extra };
}

exports.ownershipProofContext = ownershipProofContext;
