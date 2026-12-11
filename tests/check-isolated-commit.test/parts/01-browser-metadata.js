'use strict';
const S = require('../state');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const LEDGER = 'packages/ctm/lint/file-size-baseline.json';
const PATH_LEDGER = 'lint/layout-literal-baseline.json';
const OLD_TEST = 'tests/slow-export.test.js';
const NEW_TEST = 'tests-integration/slow-export.test.js';
const FREEZE = 'packages/ctm/lint/file-size-freeze.json';
const crypto = require('node:crypto');
const SPLIT_MANIFEST = 'lint/split-manifests/packages-ctm-server.js.json';
const PLAN_TEXT = '{"entry":"packages/ctm/server.js"}\n';



function git(cwd, args) {
  return S.execFileSync('git', args, { cwd, env: S.sanitizedGitEnv(), encoding: 'utf8' });
}

function writeFixtureFile(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

// Commits `committed` as the ledger, then stages `staged` plus the moved source file.
function makeLedgerRepo(t, committed, staged) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'g6-keymove-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 'fixture@example.com']);
  git(root, ['config', 'user.name', 'Fixture']);
  writeFixtureFile(root, LEDGER, `${JSON.stringify(committed, null, 2)}\n`);
  writeFixtureFile(root, 'packages/ctm/server.js', 'module.exports = {};\n');
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'base']);
  writeFixtureFile(root, LEDGER, `${JSON.stringify(staged, null, 2)}\n`);
  writeFixtureFile(root, S.MOVED_SOURCE, "'use strict';\nfunction f() {}\nmodule.exports = { f };\n");
  git(root, ['add', '-A']);
  return root;
}

function exemptLedgers(root, files) {
  return S.keyMoveOnlyLedgers(root, files);
}

function pathLedger(file, count = 3) {
  return {
    version: 1,
    entries: [
      { file: 'tests/other.test.js', rule: 'join-segment', count: 1 },
      { file, rule: 'project-literal', count },
    ],
  };
}

// Commits the ledger naming OLD_TEST, then stages `git mv` (optionally editing the moved file)
// and the `staged` ledger.
function makePathLedgerRepo(t, staged, { editMoved = false, move = true } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'g6-pathmove-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 'fixture@example.com']);
  git(root, ['config', 'user.name', 'Fixture']);
  git(root, ['config', 'gc.auto', '0']);
  git(root, ['config', 'maintenance.auto', 'false']);
  writeFixtureFile(root, PATH_LEDGER, `${JSON.stringify(pathLedger(OLD_TEST), null, 2)}\n`);
  writeFixtureFile(root, OLD_TEST, "'use strict';\nrequire('node:test')('x', () => {});\n");
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'base']);
  if (move) {
    fs.mkdirSync(path.join(root, 'tests-integration'), { recursive: true });
    git(root, ['mv', OLD_TEST, NEW_TEST]);
    if (editMoved) fs.appendFileSync(path.join(root, NEW_TEST), '// edited while moving\n');
  }
  writeFixtureFile(root, PATH_LEDGER, `${JSON.stringify(staged, null, 2)}\n`);
  git(root, ['add', '-A']);
  return root;
}

function makeFreezeRepo(t, committed, staged, extraFiles = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'g6-freeze-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 'fixture@example.com']);
  git(root, ['config', 'user.name', 'Fixture']);
  writeFixtureFile(root, FREEZE, `${JSON.stringify(committed, null, 2)}\n`);
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'base']);
  writeFixtureFile(root, FREEZE, `${JSON.stringify(staged, null, 2)}\n`);
  for (const [rel, content] of Object.entries(extraFiles)) writeFixtureFile(root, rel, content);
  git(root, ['add', '-A']);
  return root;
}

function runG6Cli(root, files, env = {}) {
  return S.spawnSync(process.execPath, [S.CLI], {
    cwd: root,
    encoding: 'utf8',
    env: { ...S.sanitizedGitEnv(), CTM_TEST_GATE_STAGED_FILES: files.join(','), CTM_TEST_GATE_MERGE_COMMIT: '0', ...env },
  });
}

// --- E1 FLOW-BACK: count ceilings and pins that are not *baseline*.json ------------------
// The destination's isolation rule also isolates the reviewed-findings/pin files whose names carry no
// "baseline": the dynamic-require declaration ledger and the per-project source pins / file-size
// ceilings. Ported to tools' paths; the destination's A4 lane file has no tools counterpart and is
// deliberately not in the set.

// The companion-scope fixtures: the declaration ledger's staged/HEAD text is INJECTED (the split
// tests' readStaged/readParent style), so no fixture repo is needed and the real index is never read.
function declarationLedger(files) {
  return `${JSON.stringify({ version: 1, sites: files.map((file) => ({ file, line: 0, kind: 'argument' })) }, null, 2)}\n`;
}

function ledgerOptions(stagedFiles, headFiles = stagedFiles) {
  return {
    readStaged: () => declarationLedger(stagedFiles),
    readParent: () => declarationLedger(headFiles),
  };
}

// A staged-set reader for the meta-test: the git index replaced by a plain map.
function stagedReader(files) {
  return (rel) => (Object.prototype.hasOwnProperty.call(files, rel) ? files[rel] : null);
}

function stagedSplit() {
  return stagedReader({ [SPLIT_MANIFEST]: S.MANIFEST_TEXT, [S.SPLIT_PLAN]: PLAN_TEXT });
}

// A merge carries the other parent's split manifests byte-identical; each was proven in its own
// split commit, and replaying its plan against the merged tree (whose entry may have moved on)
// would refuse a proof that already held.
function parentReader(byRef) {
  return (ref, rel) => {
    const files = byRef[ref] || {};
    return Object.prototype.hasOwnProperty.call(files, rel) ? files[rel] : null;
  };
}

// Typed catalog fixtures bind the authoritative raw Git blobs, not decoded JSON alone.
function browserMetadataWorld() {
  const { metadataPaths, hash } = require('../../../tools/split-file/relocate-test-family');
  const entry = 'public/js/catalog.js', paths = metadataPaths(entry);
  const recordPath = paths.manifest.replace(/\.json$/, '.logical.json');
  const plan = { version: 2, kind: 'browser-iife', entry, sourceSha256: 'a'.repeat(64) };
  const planText = JSON.stringify(plan, null, 2) + '\n', planSha256 = hash(planText);
  const manifest = { version: 2, kind: plan.kind, entry, planSha256,
    metadataFiles: [recordPath], logical: { version: 1, recordPath, planSha256 },
    files: [entry], names: {}, splices: [], oversize: [] };
  const record = { version: 1, owner: entry, sourceSha256: plan.sourceSha256,
    planSha256, planContentSha256: hash(JSON.stringify(plan)) };
  const values = { [paths.plan]: planText, [paths.manifest]: JSON.stringify(manifest),
    [recordPath]: JSON.stringify(record) };
  return { entry, paths, recordPath, values };
}
function browserMetadataOptions(values, parent = {}, algorithm = 'sha1', incoming = parent) {
  const seen = [];
  const byRef = { ':': values, HEAD: parent, MERGE_HEAD: incoming };
  return { seen, readStaged: stagedReader(values), readParent: parentReader(byRef),
    listManifests: ref => Object.keys(ref === ':' ? values : parent).filter(S.isSplitManifest),
    isStagedDeletion: file => values[file] === undefined,
    readTuple(ref, file) {
      const value = byRef[ref]?.[file];
      if (value === undefined) return null;
      const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
      const oid = crypto.createHash(algorithm).update(Buffer.from(`blob ${bytes.length}\0`)).update(bytes).digest('hex');
      return { oid, mode: '100644', bytes };
    },
    runVerify(args) { seen.push(args); return { status: 0, stdout: '', stderr: '' }; } };
}
exports.git = git;
exports.writeFixtureFile = writeFixtureFile;
exports.makeLedgerRepo = makeLedgerRepo;
exports.exemptLedgers = exemptLedgers;
exports.pathLedger = pathLedger;
exports.makePathLedgerRepo = makePathLedgerRepo;
exports.makeFreezeRepo = makeFreezeRepo;
exports.runG6Cli = runG6Cli;
exports.declarationLedger = declarationLedger;
exports.ledgerOptions = ledgerOptions;
exports.stagedReader = stagedReader;
exports.stagedSplit = stagedSplit;
exports.parentReader = parentReader;
exports.browserMetadataWorld = browserMetadataWorld;
exports.browserMetadataOptions = browserMetadataOptions;
