'use strict';
const S = require('../state');
const browserMetadata = require('../parts/01-browser-metadata');
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const LEDGER = 'packages/ctm/lint/file-size-baseline.json';
const PATH_LEDGER = 'lint/layout-literal-baseline.json';
const OLD_TEST = 'tests/slow-export.test.js';
const NEW_TEST = 'tests-integration/slow-export.test.js';
const FREEZE = 'packages/ctm/lint/file-size-freeze.json';
const FREEZE_RULE = 'freeze ledger may only lose entries or lower values; a split commit may move frozen lines onto the files its manifest emitted, never grow the total';
const crypto = require('node:crypto');
const SPLIT_MANIFEST = 'lint/split-manifests/packages-ctm-server.js.json';
const PLAN_TEXT = '{"entry":"packages/ctm/server.js"}\n';








{ const __split_t = require('node:child_process'); S.execFileSync = __split_t.execFileSync; S.spawnSync = __split_t.spawnSync; }
{ const __split_t = require('../../../tools/check-isolated-commit'); S.checkIsolatedCommit = __split_t.checkIsolatedCommit; S.isSensitive = __split_t.isSensitive; S.isRatchetFile = __split_t.isRatchetFile; S.RATCHET_FILES = __split_t.RATCHET_FILES; }
{ const __split_t = require('../../../tools/check-isolated-commit'); S.isCompanionRatchet = __split_t.isCompanionRatchet; S.ratchetCompanionScope = __split_t.ratchetCompanionScope; S.DYNAMIC_REQUIRES_LEDGER = __split_t.DYNAMIC_REQUIRES_LEDGER; }
{ const __split_t = require('../../../tools/check-isolated-commit'); S.unchangedCtmRelocations = __split_t.unchangedCtmRelocations; S.mergeCommitInProgress = __split_t.mergeCommitInProgress; }
{ const __split_t = require('../../../tools/check-isolated-commit'); S.keyMoveOnlyLedgers = __split_t.keyMoveOnlyLedgers; S.isKeyMoveOnlyDiff = __split_t.isKeyMoveOnlyDiff; S.RULE_TEXT = __split_t.RULE_TEXT; }
{ const __split_t = require('../../../tools/check-isolated-commit'); S.isRenameRetargetOnlyLedger = __split_t.isRenameRetargetOnlyLedger; }
{ const __split_t = require('../../../tools/check-isolated-commit'); S.isFreezeLedger = __split_t.isFreezeLedger; S.isFreezeLowerOrRemoveDiff = __split_t.isFreezeLowerOrRemoveDiff; S.isLintBaseline = __split_t.isLintBaseline; S.PRIVATE_DATA_BASELINE = __split_t.PRIVATE_DATA_BASELINE; }
{ const __split_t = require('../../../tools/check-isolated-commit'); S.classifyFiles = __split_t.classifyFiles; S.isCompanionGolden = __split_t.isCompanionGolden; }
{ const __split_t = require('../../../tools/git-test-env'); S.sanitizedGitEnv = __split_t.sanitizedGitEnv; }
// The two workspaces' directories come from the layout table (tools/lib-repo-layout.js), never a
// literal: the staged-file fixtures below name real source files.
{ const __split_t = require('../../../tools/lib-repo-layout'); S.projectDirs = __split_t.projectDirs; S.NAME_TO_PROJECT = __split_t.NAME_TO_PROJECT; }
S.LAYOUT_DIRS = S.projectDirs();
S.CTM_DIR = S.LAYOUT_DIRS.ctm;
S.AGENT_DIR = S.LAYOUT_DIRS[S.NAME_TO_PROJECT.get('@memda/agent')];

// --- key-move exemption -----------------------------------
// Fixtures are throwaway git repos under os.tmpdir(): the ledger starts committed,
// its retargeted form is staged, and the exemption is proved from the real
// `git diff --cached -U0 -- <ledger>` body.


S.MOVED_SOURCE = `${S.CTM_DIR}/lib/api/x.js`;

test('a ledger whose only change retargets a key (same value, new file part) is exempt', (t) => {
  const root = browserMetadata.makeLedgerRepo(
    t,
    { version: 1, files: {}, functions: { 'server.js::f': 50 } },
    { version: 1, files: {}, functions: { 'lib/api/x.js::f': 50 } },
  );
  const files = [LEDGER, S.MOVED_SOURCE, 'packages/ctm/server.js'];
  const relocations = browserMetadata.exemptLedgers(root, [LEDGER]);
  assert.deepEqual([...relocations], [LEDGER]);
  const result = S.checkIsolatedCommit(files, { relocations });
  assert.equal(result.ok, true, result.reason);
});

test('the same key move with a changed value (50 -> 51) is refused with the standard rule text', (t) => {
  const root = browserMetadata.makeLedgerRepo(
    t,
    { version: 1, files: {}, functions: { 'server.js::f': 50 } },
    { version: 1, files: {}, functions: { 'lib/api/x.js::f': 51 } },
  );
  const files = [LEDGER, S.MOVED_SOURCE, 'packages/ctm/server.js'];
  const relocations = browserMetadata.exemptLedgers(root, [LEDGER]);
  assert.equal(relocations.size, 0);
  const result = S.checkIsolatedCommit(files, { relocations });
  assert.equal(result.ok, false);
  assert.ok(result.reason.startsWith(S.RULE_TEXT), result.reason);
  assert.deepEqual(result.sensitive, [LEDGER]);
});

test('a removal-only ledger diff rides with the moved source', (t) => {
 // Two keys so dropping one is a pure `-` line (a single-key object also reflows its
 // braces, which is not a key line and therefore never qualifies).
  const root = browserMetadata.makeLedgerRepo(
    t,
    { version: 1, files: {}, functions: { 'server.js::f': 50, 'server.js::kept': 10 } },
    { version: 1, files: {}, functions: { 'server.js::kept': 10 } },
  );
  const files = [LEDGER, S.MOVED_SOURCE];
  const relocations = browserMetadata.exemptLedgers(root, [LEDGER]);
  assert.deepEqual([...relocations], [LEDGER]);
  assert.equal(S.checkIsolatedCommit(files, { relocations }).ok, true);
});

test('a ledger diff that adds a brand-new key is still isolated', (t) => {
  const root = browserMetadata.makeLedgerRepo(
    t,
    { version: 1, files: {}, functions: { 'server.js::f': 50 } },
    { version: 1, files: {}, functions: { 'lib/api/x.js::f': 50, 'brand/new.js::g': 7 } },
  );
  const files = [LEDGER, S.MOVED_SOURCE];
  const relocations = browserMetadata.exemptLedgers(root, [LEDGER]);
  assert.equal(relocations.size, 0);
  const result = S.checkIsolatedCommit(files, { relocations });
  assert.equal(result.ok, false);
  assert.deepEqual(result.sensitive, [LEDGER]);
});

test('key-move-only parsing rejects a reason row, a non-numeric value and a same-file retarget', () => {
  assert.equal(S.isKeyMoveOnlyDiff('@@ -1 +1 @@\n-  "server.js::f": 50,\n+  "lib/api/x.js::f": 50,\n'), true);
  assert.equal(S.isKeyMoveOnlyDiff('@@ -1 +0,0 @@\n-  "server.js::f": 50,\n'), true);
  assert.equal(S.isKeyMoveOnlyDiff('@@ -1 +1 @@\n-  "server.js::f": 50,\n+  "reason-server.js": "keep",\n'), false);
  assert.equal(S.isKeyMoveOnlyDiff('@@ -1 +1 @@\n-  "server.js::f": 50,\n+  "lib/api/x.js::f": 50,\n+  "brand/new.js::g": 7,\n'), false);
  assert.equal(S.isKeyMoveOnlyDiff('@@ -1 +1 @@\n-  "server.js::f": 50,\n+  "server.js::f": 51,\n'), false);
  assert.equal(S.isKeyMoveOnlyDiff('@@ -1 +1 @@\n-  "server.js::f": 50,\n+  "lib/api/x.js::g": 50,\n'), false);
});

// --- For path-VALUED ledgers: an entry follows a file that moved unchanged ----------------
// layout-literal / repo-root-join baselines name a file as a `"file": "<path>"` VALUE. The proof
// is the HEAD ledger with every renamed path retargeted, compared to the staged ledger, where the
// renames are the identical-blob renames staged in the same commit.





test('path ledger: an entry retargeted to the file\'s identical-blob rename rides with the move', (t) => {
  const root = browserMetadata.makePathLedgerRepo(t, browserMetadata.pathLedger(NEW_TEST));
  const relocations = S.keyMoveOnlyLedgers(root, [PATH_LEDGER]);
  assert.deepEqual([...relocations], [PATH_LEDGER]);
  const result = S.checkIsolatedCommit([PATH_LEDGER, NEW_TEST, OLD_TEST], { relocations });
  assert.equal(result.ok, true, result.reason);
});

test('path ledger: a retarget that also changes a count stays isolated', (t) => {
  const root = browserMetadata.makePathLedgerRepo(t, browserMetadata.pathLedger(NEW_TEST, 4));
  assert.equal(S.keyMoveOnlyLedgers(root, [PATH_LEDGER]).size, 0);
});

test('path ledger: a retarget with no staged rename of that file stays isolated', (t) => {
  const root = browserMetadata.makePathLedgerRepo(t, browserMetadata.pathLedger(NEW_TEST), { move: false });
  assert.equal(S.keyMoveOnlyLedgers(root, [PATH_LEDGER]).size, 0);
});

test('path ledger: a rename that also edits the moved file (not R100) does not exempt the ledger', (t) => {
  const root = browserMetadata.makePathLedgerRepo(t, browserMetadata.pathLedger(NEW_TEST), { editMoved: true });
  assert.equal(S.keyMoveOnlyLedgers(root, [PATH_LEDGER]).size, 0);
});

test('path ledger: the JSON proof refuses kept old entries, dropped entries and unparsable ledgers', () => {
  const renames = new Map([[OLD_TEST, NEW_TEST]]);
  const head = JSON.stringify(browserMetadata.pathLedger(OLD_TEST));
  assert.equal(S.isRenameRetargetOnlyLedger(head, JSON.stringify(browserMetadata.pathLedger(NEW_TEST)), renames), true);
  const kept = browserMetadata.pathLedger(NEW_TEST);
  kept.entries.push({ file: OLD_TEST, rule: 'project-literal', count: 3 });
  assert.equal(S.isRenameRetargetOnlyLedger(head, JSON.stringify(kept), renames), false);
  const dropped = browserMetadata.pathLedger(NEW_TEST);
  dropped.entries.shift();
  assert.equal(S.isRenameRetargetOnlyLedger(head, JSON.stringify(dropped), renames), false);
  assert.equal(S.isRenameRetargetOnlyLedger(head, head, renames), false, 'an unchanged ledger is no move');
  assert.equal(S.isRenameRetargetOnlyLedger(head, JSON.stringify(browserMetadata.pathLedger(NEW_TEST)), new Map()), false);
  assert.equal(S.isRenameRetargetOnlyLedger('{', JSON.stringify(browserMetadata.pathLedger(NEW_TEST)), renames), false);
});

// --- Freeze ledger -----
//
// The freeze ledger is the one ledger that is NOT isolated: a split commit lowers the entries of
// what it shrank and that lowering rides WITH the split's source files. Growth — an added key or a
// raised value — is refused in ANY commit. The diff proof is read from a throwaway git repo whose
// committed freeze is lowered/raised on disk and staged, driven through the CLI exactly as the checker
// drives the plain file list (CTM_TEST_GATE_STAGED_FILES from the fixture as cwd).



S.CLI = require('../../../packages/shared/repo-root.js').binScript('check-isolated-commit.js', S.__dirname);

test('the freeze ledger is recognised under a lint/ segment and is NOT a lint baseline', () => {
  assert.equal(S.isFreezeLedger(FREEZE), true);
  assert.equal(S.isFreezeLedger('lint/file-size-freeze.json'), true);
  assert.equal(S.isFreezeLedger('packages/agent/lint/file-size-freeze.json'), true);
  assert.equal(S.isFreezeLedger('bin/file-size-freeze.json'), false, 'no lint/ segment');
  assert.equal(S.isFreezeLedger(`${S.CTM_DIR}/lint/file-size-freeze.json.bak`), false);
  assert.equal(S.isFreezeLedger('packages/ctm/lint/file-size-baseline.json'), false);
  assert.equal(S.isLintBaseline(FREEZE), false, 'the freeze ledger keeps its own predicate');
});

test('the freeze-ledger diff predicate admits removals and lowerings only', () => {
  assert.equal(S.isFreezeLowerOrRemoveDiff('@@ -1 +1 @@\n-  "a.js": 1600,\n+  "a.js": 1500,\n'), true);
  assert.equal(S.isFreezeLowerOrRemoveDiff('@@ -1 +1 @@\n-  "a.js": 1600,\n+  "a.js": 1500\n'), true, 'a trailing-comma reflow is still a key line');
  assert.equal(S.isFreezeLowerOrRemoveDiff('@@ -1 +0,0 @@\n-  "a.js": 1600,\n'), true);
  assert.equal(S.isFreezeLowerOrRemoveDiff(''), true, 'an empty diff changes nothing');
  assert.equal(S.isFreezeLowerOrRemoveDiff('@@ -1 +1 @@\n-  "a.js": 1500,\n+  "a.js": 1600,\n'), false, 'a raise');
  assert.equal(S.isFreezeLowerOrRemoveDiff('@@ -1 +1 @@\n-  "a.js": 1500,\n+  "a.js": 1400,\n+  "b.js": 1900,\n'), false, 'an added key');
  assert.equal(S.isFreezeLowerOrRemoveDiff('@@ -1 +1 @@\n-  "a.js": 1500,\n+  "a.js": 1500,\n'), false, 'an unchanged value is not a lowering');
  assert.equal(S.isFreezeLowerOrRemoveDiff('@@ -1 +1 @@\n-  "a.js": 1600,\n+  {\n'), false, 'a non-key line');
});

test('freeze comma reflow is neutral when deleting four entries', () => {
  const { isFreezeSplitRelocationDiff } = require('../../../tools/check-isolated-commit');
  const diff = [
    '-  "a.js": 3307,',
    '-  "b.js": 9896,',
    '-  "c.js": 3367,',
    '-  "keep.js": 1815,',
    '-  "z.js": 6986',
    '+  "keep.js": 1815',
  ].join('\n');
  const emitted = new Set(['parts/01.js']);
  assert.equal(S.isFreezeLowerOrRemoveDiff(diff), true, 'the unchanged row only loses its comma');
  assert.equal(isFreezeSplitRelocationDiff(diff, emitted), true);
  const raised = diff.replace('+  "keep.js": 1815', '+  "keep.js": 1816');
  assert.equal(S.isFreezeLowerOrRemoveDiff(raised), false, 'comma removal cannot hide a raise');
  assert.equal(isFreezeSplitRelocationDiff(raised, emitted), false);
  assert.equal(S.isFreezeLowerOrRemoveDiff(`${diff}\n+  "stray.js": 1`), false);
  assert.equal(isFreezeSplitRelocationDiff(`${diff}\n+  "stray.js": 1`, emitted), false);
  assert.equal(isFreezeSplitRelocationDiff(`${diff}\n+  "parts/01.js": 23556`, emitted), true);
  assert.equal(isFreezeSplitRelocationDiff(`${diff}\n+  "parts/01.js": 23557`, emitted), false,
    'the unchanged comma row contributes no capacity to the relocation');
});

test('a staged lowering rides with a source file, and a staged raise is refused', (t) => {
  const committed = { version: 1, files: { 'packages/ctm/server.js': 1600, 'packages/ctm/other.js': 1700 } };
  const lowered = { version: 1, files: { 'packages/ctm/server.js': 1500, 'packages/ctm/other.js': 1700 } };
  const loweredRepo = browserMetadata.makeFreezeRepo(t, committed, lowered, {
    'packages/ctm/server.js': 'module.exports = {};\n',
  });
  const admitted = browserMetadata.runG6Cli(loweredRepo, [FREEZE, 'packages/ctm/server.js']);
  assert.equal(admitted.status, 0, admitted.stdout + admitted.stderr);

  const raised = { version: 1, files: { 'packages/ctm/server.js': 1650, 'packages/ctm/other.js': 1700 } };
  const raisedRepo = browserMetadata.makeFreezeRepo(t, committed, raised, {
    'packages/ctm/server.js': 'module.exports = {};\n',
  });
  const refused = browserMetadata.runG6Cli(raisedRepo, [FREEZE, 'packages/ctm/server.js']);
  assert.equal(refused.status, 1, refused.stdout + refused.stderr);
  assert.match(refused.stderr + refused.stdout, /freeze ledger may only lose entries or lower values/);

 // ...and a removed entry (the pure `-` line a split commit leaves behind) is admitted on its own.
  const removed = { version: 1, files: { 'packages/ctm/other.js': 1700 } };
  const removedRepo = browserMetadata.makeFreezeRepo(t, committed, removed);
  assert.equal(browserMetadata.runG6Cli(removedRepo, [FREEZE]).status, 0);
});

test('a split commit may move frozen lines onto the files its manifest emitted; the total never grows', (t) => {
  const mod = require('../../../tools/check-isolated-commit.js');
  const MANIFEST_PATH = 'lint/split-manifests/packages-ctm-public-index.html.json';
  const manifest = JSON.stringify({
    version: 1,
    entry: 'packages/ctm/public/index.html',
    kind: 'html-inline',
    files: [
      'packages/ctm/public/js/index/fn-08-create-terminal.js',
      'packages/ctm/public/js/index/init-01.js',
      'packages/ctm/public/index.html',
    ],
    oversize: [{ file: 'packages/ctm/public/js/index/fn-08-create-terminal.js', lines: 4187, name: 'createTerminal' }],
  }, null, 2);
  const committed = { version: 1, files: { 'public/index.html': 39550, 'server.js': 54160 } };

 // The container stays frozen (lowered) and the oversize part is frozen: 3000 + 4187 < 39550.
  const moved = { version: 1, files: { 'public/index.html': 3000, 'public/js/index/fn-08-create-terminal.js': 4187, 'server.js': 54160 } };
  const movedRepo = browserMetadata.makeFreezeRepo(t, committed, moved, { [MANIFEST_PATH]: manifest });
  assert.deepEqual(mod.freezeLedgerRaises(movedRepo, [FREEZE, MANIFEST_PATH]), [], 'a relocation inside a split commit is not a raise');

 // The same ledger diff with no split manifest staged is an added key: refused.
  const noManifest = browserMetadata.makeFreezeRepo(t, committed, moved);
  assert.deepEqual(mod.freezeLedgerRaises(noManifest, [FREEZE]), [FREEZE]);

 // An added key the manifest did not emit is refused even inside a split commit.
  const stray = { version: 1, files: { 'public/index.html': 3000, 'public/js/other.js': 10, 'server.js': 54160 } };
  const strayRepo = browserMetadata.makeFreezeRepo(t, committed, stray, { [MANIFEST_PATH]: manifest });
  assert.deepEqual(mod.freezeLedgerRaises(strayRepo, [FREEZE, MANIFEST_PATH]), [FREEZE]);

 // A relocation whose total grows is refused: the entry kept its old value AND the part was added.
  const grown = { version: 1, files: { 'public/index.html': 39550, 'public/js/index/fn-08-create-terminal.js': 4187, 'server.js': 54160 } };
  const grownRepo = browserMetadata.makeFreezeRepo(t, committed, grown, { [MANIFEST_PATH]: manifest });
  assert.deepEqual(mod.freezeLedgerRaises(grownRepo, [FREEZE, MANIFEST_PATH]), [FREEZE]);

 // Key spelling: a project ledger keys relative to its project, the root ledger relative to the repo.
  assert.deepEqual([...mod.emittedFreezeKeysFor(FREEZE, manifest ? JSON.parse(manifest).files : [])].sort(),
    ['public/index.html', 'public/js/index/fn-08-create-terminal.js', 'public/js/index/init-01.js']);
  assert.deepEqual([...mod.emittedFreezeKeysFor('lint/file-size-freeze.json', ['bin/a.js', 'packages/ctm/b.js'])].sort(),
    ['bin/a.js', 'packages/ctm/b.js']);
});

test('bootstrap by merge: a raise is admitted while merging a parent that has no copy of the ledger, and refused otherwise', (t) => {
  const mod = require('../../../tools/check-isolated-commit.js');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'g6-freeze-merge-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  browserMetadata.git(root, ['init', '-q', '-b', 'trunk']);
  browserMetadata.git(root, ['config', 'user.email', 'fixture@example.com']);
  browserMetadata.git(root, ['config', 'user.name', 'Fixture']);
  browserMetadata.writeFixtureFile(root, 'README.md', 'base\n');
  browserMetadata.git(root, ['add', '-A']);
  browserMetadata.git(root, ['commit', '-q', '-m', 'base']);
 // The other parent grows a file and never sees the ledger.
  browserMetadata.git(root, ['checkout', '-q', '-b', 'other']);
  browserMetadata.writeFixtureFile(root, 'packages/ctm/server.js', 'module.exports = {};\n'.repeat(3));
  browserMetadata.git(root, ['add', '-A']);
  browserMetadata.git(root, ['commit', '-q', '-m', 'grow']);
 // The ledger branch measured server.js at 1600 before that growth.
  browserMetadata.git(root, ['checkout', '-q', 'trunk']);
  browserMetadata.writeFixtureFile(root, FREEZE, `${JSON.stringify({ version: 1, files: { 'server.js': 1600 } }, null, 2)}\n`);
  browserMetadata.git(root, ['add', '-A']);
  browserMetadata.git(root, ['commit', '-q', '-m', 'ledger']);
 // A non-merge raise is still refused.
  browserMetadata.writeFixtureFile(root, FREEZE, `${JSON.stringify({ version: 1, files: { 'server.js': 1700 } }, null, 2)}\n`);
  browserMetadata.git(root, ['add', '-A']);
  assert.deepEqual(mod.freezeLedgerRaises(root, [FREEZE], { env: {} }), [FREEZE]);
  browserMetadata.git(root, ['reset', '-q', '--hard']); // drop the staged raise before merging
 // Inside the merge of `other` (which lacks the ledger) the re-measured value is admitted.
  browserMetadata.git(root, ['merge', '--no-commit', '--no-ff', 'other']);
  browserMetadata.writeFixtureFile(root, FREEZE, `${JSON.stringify({ version: 1, files: { 'server.js': 1700 } }, null, 2)}\n`);
  browserMetadata.git(root, ['add', '-A']);
  assert.deepEqual(mod.freezeLedgerRaises(root, [FREEZE, 'packages/ctm/server.js'], { env: {} }), []);
});

test('by merge with the ledger on both parents: a composed ledger within both parents\' values is admitted; a new key, a value above a parent\'s, or an un-lowered key is a raise', (t) => {
  const mod = require('../../../tools/check-isolated-commit.js');
  const { spawnSync } = require('node:child_process');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'g6-freeze-merge-both-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ledger = (files) => `${JSON.stringify({ version: 1, files }, null, 2)}\n`;
  browserMetadata.git(root, ['init', '-q', '-b', 'trunk']);
  browserMetadata.git(root, ['config', 'user.email', 'fixture@example.com']);
  browserMetadata.git(root, ['config', 'user.name', 'Fixture']);
  browserMetadata.writeFixtureFile(root, FREEZE, ledger({ 'a.js': 2000, 'b.js': 2200, 'c.js': 3000 }));
  browserMetadata.git(root, ['add', '-A']);
  browserMetadata.git(root, ['commit', '-q', '-m', 'base']);
 // The other parent split b.js in its own (proven) split commit: the entry's key goes, a part keeps the lines.
  browserMetadata.git(root, ['checkout', '-q', '-b', 'other']);
  browserMetadata.writeFixtureFile(root, FREEZE, ledger({ 'a.js': 2000, 'c.js': 3000, 'b/init/02.js': 1754 }));
  browserMetadata.git(root, ['add', '-A']);
  browserMetadata.git(root, ['commit', '-q', '-m', 'split b']);
 // This parent lowered a.js.
  browserMetadata.git(root, ['checkout', '-q', 'trunk']);
  browserMetadata.writeFixtureFile(root, FREEZE, ledger({ 'a.js': 1900, 'b.js': 2200, 'c.js': 3000 }));
  browserMetadata.git(root, ['add', '-A']);
  browserMetadata.git(root, ['commit', '-q', '-m', 'lower a']);
  spawnSync('git', ['merge', '--no-commit', '--no-ff', 'other'], { cwd: root, encoding: 'utf8', env: S.sanitizedGitEnv() });
  const stage = (files) => { browserMetadata.writeFixtureFile(root, FREEZE, ledger(files)); browserMetadata.git(root, ['add', FREEZE]); };
  stage({ 'a.js': 1900, 'c.js': 3000, 'b/init/02.js': 1754 });
  assert.deepEqual(mod.freezeLedgerRaises(root, [FREEZE], { env: {} }), [], 'the composed ledger: the relocated key from one parent, the lowered value from the other');
  stage({ 'a.js': 2000, 'c.js': 3000, 'b/init/02.js': 1754 });
  assert.deepEqual(mod.freezeLedgerRaises(root, [FREEZE], { env: {} }), [FREEZE], 'taking the other parent verbatim un-lowers a.js');
  stage({ 'a.js': 1900, 'c.js': 3000, 'b/init/02.js': 1800 });
  assert.deepEqual(mod.freezeLedgerRaises(root, [FREEZE], { env: {} }), [FREEZE], 'above the value the parent carries');
  stage({ 'a.js': 1900, 'c.js': 3000, 'b/init/02.js': 1754, 'd.js': 100 });
  assert.deepEqual(mod.freezeLedgerRaises(root, [FREEZE], { env: {} }), [FREEZE], 'a key no parent carries');
  assert.equal(mod.freezeWithinParents('not json', [ledger({ 'a.js': 1 })]), false);
  assert.equal(mod.freezeWithinParents(ledger({ 'a.js': 1 }), [null, undefined]), false);
  assert.equal(mod.freezeWithinParents(ledger({ 'a.js': 1 }), [null, ledger({ 'a.js': 1 })]), true);
});

test('a brand-new freeze ledger (the --write-freeze bootstrap commit) is admitted', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'g6-freeze-bootstrap-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  browserMetadata.git(root, ['init', '-q']);
  browserMetadata.git(root, ['config', 'user.email', 'fixture@example.com']);
  browserMetadata.git(root, ['config', 'user.name', 'Fixture']);
  browserMetadata.writeFixtureFile(root, 'README.md', '# base\n');
  browserMetadata.git(root, ['add', '-A']);
  browserMetadata.git(root, ['commit', '-q', '-m', 'base']);
  browserMetadata.writeFixtureFile(root, FREEZE, `${JSON.stringify({ version: 1, files: { 'packages/ctm/server.js': 64517 } }, null, 2)}\n`);
  browserMetadata.git(root, ['add', '-A']);
  const result = browserMetadata.runG6Cli(root, [FREEZE]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('the freeze-ledger refusal is reported by checkIsolatedCommit itself', () => {
  const result = S.checkIsolatedCommit([FREEZE, 'packages/ctm/server.js'], { freezeRaises: [FREEZE] });
  assert.equal(result.ok, false);
  assert.equal(result.reason, `${FREEZE_RULE}\n  freeze ledger: ${FREEZE}`);
  assert.deepEqual(result.offenders, [FREEZE]);
});

S.mixedMergeFiles = [
  'packages/ctm/tests/quarantine.json',
  'packages/ctm/lint/file-size-baseline.json',
  'packages/ctm/server.js',
];

test('ordinary commits still isolate quarantine and baseline changes', () => {
  const result = S.checkIsolatedCommit(S.mixedMergeFiles);
  assert.equal(result.ok, false);
  assert.deepEqual(result.offenders, ['packages/ctm/server.js']);
});

test('merge commits may integrate already-isolated parent histories', () => {
  const result = S.checkIsolatedCommit(S.mixedMergeFiles, { mergeCommit: true });
  assert.equal(result.ok, true);
  assert.match(result.reason, /merge commit/i);
});

test('test fixtures can force ordinary or merge state without inheriting ambient MERGE_HEAD', () => {
  assert.equal(S.mergeCommitInProgress(process.cwd(), { CTM_TEST_GATE_MERGE_COMMIT: '0' }), false);
  assert.equal(S.mergeCommitInProgress(process.cwd(), { CTM_TEST_GATE_MERGE_COMMIT: '1' }), true);
});

test('test-hygiene and test-file-count baselines are treated as isolated files', () => {
  const result = S.checkIsolatedCommit([
    'packages/ctm/lint/test-hygiene-baseline.json',
    'packages/agent/lint/test-hygiene-baseline.json',
    'packages/ctm/lint/test-file-count-baseline.json',
    'packages/agent/lint/test-file-count-baseline.json',
  ]);
  assert.equal(result.ok, true);
});

test('the root private-data ledger is a committed reviewed-findings ratchet, isolated like the lint/*baseline*.json ones', () => {
 // `.private-data-baseline.json` lives at the repository ROOT, not under a `lint/` segment, so
 // `isLintBaseline`'s segment walk alone would miss it; it is named explicitly and only at that
 // exact path.
  assert.equal(S.isLintBaseline(S.PRIVATE_DATA_BASELINE), true);
  assert.equal(S.isLintBaseline('packages/ctm/.private-data-baseline.json'), false,
    'only the repository-root ledger is the recognised path');

 // The ledger alone (or with the other isolation ledgers) is an isolated commit.
  const alone = S.checkIsolatedCommit([S.PRIVATE_DATA_BASELINE]);
  assert.equal(alone.ok, true, alone.reason);
  assert.deepEqual(alone.sensitive, [S.PRIVATE_DATA_BASELINE]);

  const withLedgers = S.checkIsolatedCommit([
    S.PRIVATE_DATA_BASELINE,
    'packages/ctm/tests/quarantine.json',
    'packages/ctm/lint/file-size-baseline.json',
  ]);
  assert.equal(withLedgers.ok, true, withLedgers.reason);

 // ...and a behaviour file riding along is refused, naming the ledger as sensitive.
  const mixed = S.checkIsolatedCommit([S.PRIVATE_DATA_BASELINE, 'tools/check-private-data.js']);
  assert.equal(mixed.ok, false);
  assert.ok(mixed.reason.startsWith(S.RULE_TEXT), mixed.reason);
  assert.match(mixed.reason, /\.private-data-baseline\.json/);
  assert.deepEqual(mixed.sensitive, [S.PRIVATE_DATA_BASELINE]);
  assert.deepEqual(mixed.offenders, ['tools/check-private-data.js']);
});

test('the private-data ledger is not exempted by the key-move path (its diff is not key lines)', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'g6-privatedata-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  browserMetadata.git(root, ['init', '-q']);
  browserMetadata.git(root, ['config', 'user.email', 'fixture@example.com']);
  browserMetadata.git(root, ['config', 'user.name', 'Fixture']);
  browserMetadata.writeFixtureFile(root, S.PRIVATE_DATA_BASELINE, `${JSON.stringify({ version: 2, fingerprints: ['aa'] }, null, 2)}\n`);
  browserMetadata.git(root, ['add', '-A']);
  browserMetadata.git(root, ['commit', '-q', '-m', 'base']);
  browserMetadata.writeFixtureFile(root, S.PRIVATE_DATA_BASELINE, `${JSON.stringify({ version: 2, fingerprints: ['aa', 'bb'] }, null, 2)}\n`);
  browserMetadata.git(root, ['add', '-A']);

  assert.equal(S.keyMoveOnlyLedgers(root, [S.PRIVATE_DATA_BASELINE]).size, 0,
    'a fingerprint-array diff is not a key move, so the ledger stays sensitive');

  const cli = browserMetadata.runG6Cli(root, [S.PRIVATE_DATA_BASELINE, 'tools/check-private-data.js']);
  assert.equal(cli.status, 1, cli.stdout + cli.stderr);
  assert.match(cli.stderr + cli.stdout, /\.private-data-baseline\.json/);
});

test('companion rule: a golden may ride with the source files in its own scope', () => {
  const result = S.checkIsolatedCommit([
    'packages/ctm/lint/ws-golden.json',
    'packages/ctm/lib/ws/lifecycle.js',
    'packages/ctm/server.js',
    'packages/ctm/tests/ws-router-parity.test.js',
  ]);
  assert.equal(result.ok, true, result.reason);
  assert.deepEqual(result.sensitive, []);
});

test('companion rule: a golden staged with only out-of-scope files is still isolated', () => {
  const result = S.checkIsolatedCommit([
    'packages/ctm/lint/ws-golden.json',
    'packages/agent/lib/brain.js',
  ]);
  assert.equal(result.ok, false);
  assert.deepEqual(result.offenders, ['packages/agent/lib/brain.js']);
});

test('companion rule never extends to quarantine or lint baselines', () => {
  const result = S.checkIsolatedCommit([
    'packages/ctm/lint/ws-golden.json',
    'packages/ctm/lint/flag-read-baseline.json',
    'packages/ctm/lib/ws/lifecycle.js',
  ]);
  assert.equal(result.ok, false);
  assert.deepEqual(result.sensitive, ['packages/ctm/lint/flag-read-baseline.json']);
});

// The batch integrator splits a
// batch's changed files into the ONE batch commit and the follow-up isolation commit by asking this script
// (`--classify-json`), read-only, from inside the tree being integrated.
test('--classify-json splits a batch by the same rule the pre-commit half enforces', () => {
  const files = [
    'packages/ctm/lib/ws/router.js',
    'packages/ctm/lint/ws-golden.json',
    'packages/ctm/tests/.deflake/x.log',
    'packages/ctm/lint/route-golden.json',
    '.private-data-baseline.json',
    'packages/ctm/tests/quarantine.json',
  ];
  const expected = {
    batchFiles: [
      'packages/ctm/lib/ws/router.js',
      'packages/ctm/lint/ws-golden.json',
      'packages/ctm/tests/.deflake/x.log',
    ],
    followupFiles: [
      'packages/ctm/lint/route-golden.json',
      '.private-data-baseline.json',
      'packages/ctm/tests/quarantine.json',
    ],
  };
  assert.deepEqual(S.classifyFiles(files), expected);
  assert.deepEqual(S.classifyFiles([]), { batchFiles: [], followupFiles: [] });
 // The two halves ARE the pre-commit answer: the batch half carries no sensitive file (its golden is
 // a companion of the changed lib/ws/ source), the follow-up half is an isolated commit on its own.
  assert.equal(S.isSensitive(expected.batchFiles[1]), true);
  assert.equal(S.isCompanionGolden(expected.batchFiles[1], expected.batchFiles), true);

 // The mode the integrator spawns: JSON on stdout, exit 0, nothing staged and nothing written.
  const result = S.spawnSync(process.execPath, [S.CLI, '--classify-json', '--files', files.join(',')], {
    cwd: path.resolve(S.__dirname, '..'),
    encoding: 'utf8',
    env: S.sanitizedGitEnv(),
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.trim()), expected);
});

// Raw Git records prove both blobs and modes; a similar-looking filename is not evidence.
test('admits only byte-identical CTM directory relocations', () => {
  const oid = 'a'.repeat(40);
  const old = 'legacy-ctm/lint/test-timing-baseline.json';
  const moved = 'packages/ctm/lint/test-timing-baseline.json';
  const raw = `:100644 100644 ${oid} ${oid} R100\0${old}\0${moved}\0`;
  const relocations = S.unchangedCtmRelocations(raw);
  assert.deepEqual([...relocations], [old, moved]);
  assert.equal(S.checkIsolatedCommit([old, moved, 'server.js'], { relocations }).ok, true);
  for (const changed of [
    raw.replace(`${oid} R100`, `${'b'.repeat(40)} R100`),
    raw.replace('100644 100644', '100644 100755'),
    raw.replace('R100', 'R099'),
    raw.replace('packages/ctm/lint/', 'elsewhere/lint/'),
  ]) {
    assert.equal(S.unchangedCtmRelocations(changed).size, 0);
    assert.equal(S.checkIsolatedCommit([old, moved, 'server.js'], {
      relocations: S.unchangedCtmRelocations(changed),
    }).ok, false);
  }
});

test('relocation parsing consumes both paths and preserves isolation of other edits', () => {
  const oid = 'a'.repeat(40);
  const old = 'legacy-ctm/tests/quarantine.json';
  const moved = 'packages/ctm/tests/quarantine.json';
  const raw = `:100644 100644 ${oid} ${oid} R100\0${old}\0${moved}\0`
    + `:100644 100644 ${oid} ${'b'.repeat(40)} M\0memda/lint/test-timing-baseline.json\0`;
  const result = S.checkIsolatedCommit([old, moved, 'packages/agent/lint/test-timing-baseline.json', 'server.js'], {
    relocations: S.unchangedCtmRelocations(raw),
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.sensitive, ['packages/agent/lint/test-timing-baseline.json']);
  assert.deepEqual(result.offenders, ['server.js']);
});


test('shared hook protocol pins the declared CTM layout without accepting a substituted or tampered pin', () => {
  const crypto = require('node:crypto');
  const path = require('node:path');
  const { binDirName } = require('../../../packages/shared/repo-root');
  const { assertCompatible, REQUIRED_FILES, manifest, manifestPath } = require('../../../tools/test-broker-protocol');
  const root = path.resolve('protocol-fixture');
  const bytes = Buffer.from('pinned fixture bytes');
  const digest = crypto.createHash('sha256').update(bytes).digest('hex');
 // The ONE CTM runner the protocol pins, DERIVED from the pinned set (it lives under the CTM
 // project's own `bin/`, whose directory name is `bin` here and `tools` in the OSS export), plus a
 // second spelling a manifest must NOT be able to substitute for it.
  const pinnedRunner = REQUIRED_FILES.find((file) => file.endsWith('/bin/run-test-suite.js'));
  const foreignRunner = '../foreign-ctm/bin/run-test-suite.js';
  const make = (runner = pinnedRunner) => ({ ...manifest, files: Object.fromEntries(REQUIRED_FILES.map((file) => [
    file === pinnedRunner ? runner : file, digest,
  ])) });
  const verify = (value) => assertCompatible(root, { fsImpl: {
    readFileSync(file) { return file === manifestPath(root) ? JSON.stringify(value) : bytes; },
  } });
  assert.equal(verify(make()).protocolVersion, manifest.protocolVersion);
  // The declared layout is the ONLY one admitted: a manifest that spells the CTM runner any other
  // way is unpinned, and so is one that carries no CTM runner pin at all.
  assert.throws(() => verify(make(foreignRunner)), /unpinned broker protocol manifest/);
  const missing = make();
  delete missing.files[pinnedRunner];
  assert.throws(() => verify(missing), /unpinned broker protocol manifest/);
  const tampered = make();
  tampered.files[pinnedRunner] = 'b'.repeat(64);
  assert.throws(() => verify(tampered), /digest mismatch/);
  const brokerSplit = require('../../../lint/split-manifests/tools-test-slot-broker.js.json');
  for (const source of brokerSplit.files) {
    const file = path.posix.relative(binDirName(S.__dirname), source);
    assert.ok(REQUIRED_FILES.includes(file), `broker implementation is not pinned: ${file}`);
    const absent = make();
    delete absent.files[file];
    assert.throws(() => verify(absent), /unpinned broker protocol manifest/);
    const changedPin = make();
    changedPin.files[file] = 'b'.repeat(64);
    assert.throws(() => verify(changedPin), /digest mismatch/);
  }
});

test('covers the pin and ceiling files that are not named *baseline*.json, root and per-project', () => {
 // The data-migrator package's directory -- `packages/installer/` here, whatever the export names it.
 // Derived from the layout table, never written as
 // a literal: the export's path pass re-spells a literal `packages/installer/`, and the layout-literal
 // export view reads that re-spelled form as a layout spelling this tree does not have.
  const installerDir = S.LAYOUT_DIRS.installer
    || S.LAYOUT_DIRS[S.NAME_TO_PROJECT.get('@memda/installer')];
  const ratchets = [
    'tests/dynamic-requires.json',
    'lint/source-pins.json',
    'lint/file-size.config.json',
    'packages/ctm/lint/source-pins.json',
    'packages/ctm/lint/file-size.config.json',
    'packages/agent/lint/source-pins.json',
    `${installerDir}/lint/file-size.config.json`,
  ];
 // The co-staged file must sit OUTSIDE the ratchet's companion scope (below): a CTM file for a
 // pin that owns `packages/ctm/`, any file for a ledger that declares nothing here.
  const outsiderFor = (file) => (file.startsWith('packages/ctm/') ? 'packages/agent/lib/brain.js' : 'packages/ctm/server.js');
  for (const file of ratchets) {
    assert.equal(S.isSensitive(file), true, `${file} must be isolation-sensitive`);
    const outsider = outsiderFor(file);
    const mixed = S.checkIsolatedCommit([file, outsider], browserMetadata.ledgerOptions([], []));
    assert.equal(mixed.ok, false, `${file} bundled with ${outsider} must be refused`);
    assert.deepEqual(mixed.offenders, [outsider]);
    assert.ok(mixed.reason.startsWith(S.RULE_TEXT), mixed.reason);
    assert.match(mixed.reason, new RegExp(`sensitive: ${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  }

 // Every entry of the exported set classifies, whatever the set holds.
  for (const file of S.RATCHET_FILES) {
    assert.equal(S.isRatchetFile(file), true, `${file} is a RATCHET_FILES entry`);
    assert.equal(S.isSensitive(file), true, `${file} must be isolation-sensitive`);
  }

 // The ratchet files alone -- the whole set at once -- are the isolated commit the rule asks for.
  const alone = S.checkIsolatedCommit(ratchets);
  assert.equal(alone.ok, true, alone.reason);
  assert.deepEqual(alone.sensitive, ratchets);
  assert.deepEqual(alone.offenders, []);

  for (const file of [
    'tools/file-size-lint.js',
    'lint/lint-chain.json',
    'packages/ctm/lint/other-config.json',
    'packages/agent/lint/ddl-outside-runner.config.json',
    'tests/dynamic-requires.test.js',
  ]) {
    assert.equal(S.isSensitive(file), false, `${file} is not a ratchet file`);
    assert.equal(S.isRatchetFile(file), false, `${file} is not a ratchet file`);
  }
});

// --- E1 FLOW-BACK companion scopes ------------------------------------------------------------
// The ledger is a projection of the code it declares and a pin of its own project, so isolation
// would force a red commit between the two orders (`tools/test-impact-graph.js` calls the missing
// declaration "stale"; `tools/source-pin-lint.js` asserts content). Each rides with its own scope and
// with nothing else; `file-size.config.json` has no scope at all.

test('E1 companion scope: the declaration ledger rides with a file it declares', () => {
  const declared = 'tools/forwarded-require-sites.js';
  const files = [S.DYNAMIC_REQUIRES_LEDGER, declared];
  const options = browserMetadata.ledgerOptions([declared]);
  assert.equal(S.isCompanionRatchet(S.DYNAMIC_REQUIRES_LEDGER, files, options), true);
  assert.deepEqual([...S.ratchetCompanionScope(S.DYNAMIC_REQUIRES_LEDGER, files, options)], [declared]);
  const result = S.checkIsolatedCommit(files, options);
  assert.equal(result.ok, true, result.reason);
  assert.deepEqual(result.offenders, []);
});

test('E1 companion scope: the declaration ledger is refused with a file it does not declare, naming it', () => {
  const declared = 'tools/forwarded-require-sites.js';
  const outsider = 'tools/test-gate.sh';
  const options = browserMetadata.ledgerOptions([declared]);
  const files = [S.DYNAMIC_REQUIRES_LEDGER, declared, outsider];
  assert.equal(S.isCompanionRatchet(S.DYNAMIC_REQUIRES_LEDGER, files, options), false);
  const result = S.checkIsolatedCommit(files, options);
  assert.equal(result.ok, false);
  assert.deepEqual(result.offenders, [outsider]);
  assert.ok(result.reason.startsWith(S.RULE_TEXT), result.reason);
  assert.match(result.reason, /also staged \(not allowed\): tools\/test-gate\.sh/);
});

test('E1 companion scope: a declaration REMOVAL rides with the code removal it follows', () => {
  const removed = 'bin/retired-site.js';
  const files = [S.DYNAMIC_REQUIRES_LEDGER, removed];
 // Staged ledger no longer names it; HEAD's still does -- the code being removed is what HEAD
 // declared, so the removal commit is the ledger's own projection.
  const options = browserMetadata.ledgerOptions([], [removed]);
  assert.equal(S.isCompanionRatchet(S.DYNAMIC_REQUIRES_LEDGER, files, options), true);
  const result = S.checkIsolatedCommit(files, options);
  assert.equal(result.ok, true, result.reason);
  assert.deepEqual(result.offenders, []);
});

test('E1 companion scope: a per-project source pin rides with its own project, never another project or the root', () => {
  const pin = 'packages/ctm/lint/source-pins.json';
  const inProject = [pin, 'packages/ctm/lib/auth-rules.js'];
  assert.equal(S.isCompanionRatchet(pin, inProject), true);
  assert.equal(S.checkIsolatedCommit(inProject).ok, true);

 // Another project's file, spelled through the layout table (the export renames the directory).
  const otherFile = `${require('../../../tools/lib-repo-layout').projectDirs()['memda']}/lib/brain.js`;
  const otherProject = [pin, otherFile];
  assert.equal(S.isCompanionRatchet(pin, otherProject), false);
  const refusedOther = S.checkIsolatedCommit(otherProject);
  assert.equal(refusedOther.ok, false);
  assert.deepEqual(refusedOther.offenders, [otherFile]);

  const atRoot = [pin, 'tools/test-gate.sh'];
  const refusedRoot = S.checkIsolatedCommit(atRoot);
  assert.equal(refusedRoot.ok, false);
  assert.deepEqual(refusedRoot.offenders, ['tools/test-gate.sh']);

 // A second project's pin is scoped to that project, not to the tree.
  const sourcePin = `${S.AGENT_DIR}/lint/source-pins.json`;
  assert.equal(S.checkIsolatedCommit([sourcePin, `${S.AGENT_DIR}/lib/brain.js`]).ok, true);
  const crossProject = S.checkIsolatedCommit([sourcePin, `${S.CTM_DIR}/lib/auth-rules.js`]);
  assert.equal(crossProject.ok, false);
  assert.deepEqual(crossProject.offenders, [`${S.CTM_DIR}/lib/auth-rules.js`]);
});

test('E1 companion scope: file-size.config.json has none -- a solo commit is green, anything else is refused', () => {
  assert.equal(S.checkIsolatedCommit(['lint/file-size.config.json']).ok, true);
  assert.equal(S.checkIsolatedCommit([`${S.CTM_DIR}/lint/file-size.config.json`]).ok, true);
  assert.equal(S.isCompanionRatchet('lint/file-size.config.json', ['lint/file-size.config.json', 'tools/file-size-lint.js']), false);

  const root = S.checkIsolatedCommit(['lint/file-size.config.json', 'tools/file-size-lint.js']);
  assert.equal(root.ok, false);
  assert.deepEqual(root.offenders, ['tools/file-size-lint.js']);

  const project = S.checkIsolatedCommit([`${S.CTM_DIR}/lint/file-size.config.json`, `${S.CTM_DIR}/server.js`]);
  assert.equal(project.ok, false);
  assert.deepEqual(project.offenders, [`${S.CTM_DIR}/server.js`]);
});

// --- split-commit exemption ---------------------------
// Lead review: the commit MESSAGE is not readable at pre-commit time (githooks(5) runs
// pre-commit before git obtains the message), so the pre-commit exemption is detected from the
// STAGED SET -- a staged `lint/split-manifests/<slug>.json` naming its entry, plus that entry's
// staged plan -- and the proof is `split-file.js verify --staged` exiting 0. The message half lives
// in --check-commit-message, driven here through the exported checkCommitMessage().

{ const __split_t = require('../../../tools/check-isolated-commit'); S.parseSplitTrailer = __split_t.parseSplitTrailer; S.planPathFor = __split_t.planPathFor; S.isSplitManifest = __split_t.isSplitManifest; S.detectSplitCommit = __split_t.detectSplitCommit; S.splitVerifyResult = __split_t.splitVerifyResult; S.checkCommitMessage = __split_t.checkCommitMessage; }


S.SPLIT_ENTRY = `${S.CTM_DIR}/server.js`;
S.SPLIT_PLAN = S.planPathFor(S.SPLIT_ENTRY);
// The plan path as a regex source: its slug follows the ENTRY's own directory (from the layout
// table, never a spelled one), so a refusal is matched against the derived name.
S.SPLIT_PLAN_RE = S.SPLIT_PLAN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

S.MANIFEST_TEXT = `${JSON.stringify({
  version: 1,
  entry: S.SPLIT_ENTRY,
  kind: 'cjs',
  files: [`${S.CTM_DIR}/server/parts/01.js`],
}, null, 2)}\n`;


S.SPLIT_FILES = [
  `${S.CTM_DIR}/server.js`,
  `${S.CTM_DIR}/server/parts/01.js`,
  `${S.CTM_DIR}/lint/file-size-baseline.json`,
  `${S.CTM_DIR}/lint/route-golden.json`,
];

test('a split commit that stages the manifest, its plan and a passing verify is admitted', () => {
  let asked = null;
  const result = S.checkIsolatedCommit([...S.SPLIT_FILES, SPLIT_MANIFEST, S.SPLIT_PLAN], {
    readStaged: browserMetadata.stagedSplit(),
    runVerify: (args) => { asked = args; return { status: 0, stdout: '', stderr: '' }; },
  });
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.exemption, 'split-commit');
  assert.equal(result.entry, S.SPLIT_ENTRY);
  assert.equal(result.plan, S.SPLIT_PLAN);
  assert.deepEqual(asked, ['verify', '--staged', '--plan', S.SPLIT_PLAN]);
});

test('a stale Split-File trailer in the message does NOT enable the exemption', () => {
 // At pre-commit time `$GIT_DIR/COMMIT_EDITMSG` still holds the PREVIOUS commit's message.
 // The message is not consulted here at all, so a leftover trailer cannot admit the next commit.
  const result = S.checkIsolatedCommit(S.SPLIT_FILES, {
    message: `earlier split\n\nSplit-File: ${S.SPLIT_ENTRY} plan=${'a'.repeat(64)}\n`,
    runVerify: () => { throw new Error('verify must not run: no split manifest is staged'); },
  });
  assert.equal(result.ok, false);
  assert.match(result.reason, new RegExp(S.RULE_TEXT.split('\n')[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.ok(result.offenders.includes(`${S.CTM_DIR}/server/parts/01.js`));
});

test('a tampered ledger fails verify and the output is quoted in the refusal', () => {
  const result = S.checkIsolatedCommit([...S.SPLIT_FILES, SPLIT_MANIFEST, S.SPLIT_PLAN], {
    readStaged: browserMetadata.stagedSplit(),
    runVerify: () => ({
      status: 1,
      stdout: 'verify: packages/ctm/server/parts/01.js OK\n'
        + 'ledger: packages/ctm/lint/file-size-baseline.json DIFF 412\n',
      stderr: '',
    }),
  });
  assert.equal(result.ok, false);
  assert.match(result.reason, new RegExp(`^split commit failed its proof \\(${S.SPLIT_PLAN_RE}\\):`));
  assert.match(result.reason, /ledger: packages\/ctm\/lint\/file-size-baseline\.json DIFF 412/);
  assert.deepEqual(result.offenders, result.sensitive);
});

test('a staged split manifest without its plan is refused before verify runs', () => {
  const result = S.checkIsolatedCommit([...S.SPLIT_FILES, SPLIT_MANIFEST], {
    readStaged: browserMetadata.stagedReader({ [SPLIT_MANIFEST]: S.MANIFEST_TEXT }),
    runVerify: () => { throw new Error('verify must not run without the plan'); },
  });
  assert.equal(result.ok, false);
  assert.match(result.reason, new RegExp(`but not its plan ${S.SPLIT_PLAN_RE}`));
});

test('an unreadable or invalid staged split manifest is refused, not crashed on', () => {
  const unreadable = S.checkIsolatedCommit([...S.SPLIT_FILES, SPLIT_MANIFEST], {
    readStaged: () => null,
    runVerify: () => { throw new Error('verify must not run when the manifest cannot be read'); },
  });
  assert.equal(unreadable.ok, false);
  assert.match(unreadable.reason, /staged split manifest cannot be read/);

  const invalid = S.checkIsolatedCommit([...S.SPLIT_FILES, SPLIT_MANIFEST], {
    readStaged: () => 'not json',
    runVerify: () => { throw new Error('verify must not run on an invalid manifest'); },
  });
  assert.equal(invalid.ok, false);
  assert.match(invalid.reason, /staged split manifest is not valid JSON/);

  const entryless = S.checkIsolatedCommit([...S.SPLIT_FILES, SPLIT_MANIFEST], {
    readStaged: () => '{"version":1}',
    runVerify: () => { throw new Error('verify must not run without an entry'); },
  });
  assert.equal(entryless.ok, false);
  assert.match(entryless.reason, /names no usable entry/);
});

test('isSplitManifest recognises only lint/split-manifests/<slug>.json', () => {
  assert.equal(S.isSplitManifest(SPLIT_MANIFEST), true);
  assert.equal(S.isSplitManifest(`${S.CTM_DIR}/lint/split-manifests/x.json`), false);
  assert.equal(S.isSplitManifest('lint/split-manifests'), false);
  assert.equal(S.isSplitManifest('lint/split-manifests/deeper/x.json'), false);
  assert.equal(S.isSplitManifest('lint/split-manifests/x.json.bak'), false);
});

test('detectSplitCommit names the entry from the staged manifest, not the message', () => {
  assert.equal(S.detectSplitCommit(S.SPLIT_FILES, {}), null);
  assert.deepEqual(S.detectSplitCommit([SPLIT_MANIFEST], { readStaged: browserMetadata.stagedSplit() }), {
    entry: S.SPLIT_ENTRY,
    plan: S.SPLIT_PLAN,
    manifestPath: SPLIT_MANIFEST,
  });
});

test('a staged DELETION of a split manifest is an un-split, not a split commit to prove', () => {
 // The index holds no bytes for a deleted manifest; it must not be reported as unreadable.
  const deleted = (rel) => rel === SPLIT_MANIFEST;
  assert.equal(S.detectSplitCommit([SPLIT_MANIFEST], { readStaged: () => null, isStagedDeletion: deleted }), null);
 // A manifest that is staged but unreadable is still refused.
  assert.match(S.detectSplitCommit([SPLIT_MANIFEST], { readStaged: () => null, isStagedDeletion: () => false }).reason, /cannot be read/);
});

test('only the LAST paragraph of the message is read for the trailer', () => {
  const plan = 'a'.repeat(64);
  assert.deepEqual(S.parseSplitTrailer(`subject\n\nSplit-File: ${S.SPLIT_ENTRY} plan=${plan}\n\nbody after\n`), null);
  assert.deepEqual(
    S.parseSplitTrailer(`subject\n\nSplit-File: ${S.SPLIT_ENTRY} plan=${plan}\n`),
    { entry: S.SPLIT_ENTRY, plan },
  );
  assert.deepEqual(
    S.parseSplitTrailer(`subject\n\nSplit-File: ${S.SPLIT_ENTRY} plan=${plan}\nCo-Authored-By: X <x@y>\n`),
    { entry: S.SPLIT_ENTRY, plan },
  );
});

test('the trailer grammar rejects unsafe entries and non-hex plan shas', () => {
  const plan = 'a'.repeat(64);
  for (const bad of [
    `Split-File: ../escape.js plan=${plan}`,
    `Split-File: /abs/server.js plan=${plan}`,
    `Split-File: ~/server.js plan=${plan}`,
    `Split-File: packages/ctm/server.js plan=${'a'.repeat(63)}`,
    `Split-File: packages/ctm/server.js plan=${'z'.repeat(64)}`,
    `Split-File:packages/ctm/server.js plan=${plan}`,
  ]) {
    assert.equal(S.parseSplitTrailer(`subject\n\n${bad}\n`), null, `${bad} must not parse`);
  }
});

test('the freeze-ledger rule still runs first inside a split commit', () => {
  const freeze = `${S.CTM_DIR}/lint/file-size-freeze.json`;
  const result = S.checkIsolatedCommit([freeze, ...S.SPLIT_FILES, SPLIT_MANIFEST, S.SPLIT_PLAN], {
    freezeRaises: [freeze],
    readStaged: browserMetadata.stagedSplit(),
    runVerify: () => { throw new Error('verify must not run: the freeze rule decides first'); },
  });
  assert.equal(result.ok, false);
  assert.match(result.reason, /freeze ledger/);
});

test('splitVerifyResult defaults to tools/split-file.js verify --staged --plan <plan>', () => {
  const seen = [];
  const ok = S.splitVerifyResult(
    { entry: S.SPLIT_ENTRY, plan: S.SPLIT_PLAN, manifestPath: SPLIT_MANIFEST },
    { readStaged: browserMetadata.stagedSplit(), runVerify: (args) => { seen.push(args); return { status: 0, stdout: '', stderr: '' }; } },
  );
  assert.deepEqual(seen, [['verify', '--staged', '--plan', S.SPLIT_PLAN]]);
  assert.equal(ok.ok, true);
  assert.equal(ok.entry, S.SPLIT_ENTRY);
});

// --- the commit-msg half ---------------------------------------------

S.REQUIRED_TRAILER = `Split-File: ${S.SPLIT_ENTRY} plan=`
  + crypto.createHash('sha256').update(PLAN_TEXT).digest('hex');