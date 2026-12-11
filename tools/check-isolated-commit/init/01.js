'use strict';
const S = require('../state');
const isFreeze = require('../parts/01-is-freeze');
const pmergeCommit = require('../parts/02-merge-commit');
const PRIVATE_DATA_BASELINE = '.private-data-baseline.json';
const FREEZE_LEDGER_RULE = 'freeze ledger may only lose entries or lower values; a split commit may move frozen lines onto the files its manifest emitted, never grow the total';
const SPLIT_TRAILER = /^Split-File:\s+(\S+)\s+plan=([0-9a-f]{64})\s*$/;
const MANIFEST_DIR = 'lint/split-manifests';
const DYNAMIC_REQUIRES_LEDGER = 'tests/dynamic-requires.json';
const RAF_SITE_BASELINE = 'packages/ctm/lint/raf-site-baseline.json';



// An ordinary commit that touches the quarantine ledger, a lint
// ratchet baseline, or a checked-in golden file must contain ONLY such files (plus
// tests/.deflake/ evidence logs) -- never bundled with a behavior change, so a
// reviewer can trust that a diff touching test infrastructure IS test infrastructure,
// nothing else riding along unreviewed.
//
// Side-effect-free core (checkIsolatedCommit) so a meta-test can drive it against a
// fake staged-file list without mutating the real git index.
//
// The freeze-ledger exception: the generated file-size
// freeze ledger is the exception to isolation — a lower-or-remove-only diff is admitted
// alongside any other file, because a split commit lowers the entries of what it shrank.
// A raised value or an added key is refused in every commit (FREEZE_LEDGER_RULE).




{ const __split_t = require('node:child_process'); S.execFileSync = __split_t.execFileSync; S.spawnSync = __split_t.spawnSync; }

{ const __split_t = require('../../freeze-merge-bound.js'); S.freezeMergeBound = __split_t.freezeMergeBound; }
{ const __split_t = require('../../split-file/metadata-relocation.js'); S.isSplitMetadataRelocation = __split_t.isSplitMetadataRelocation; S.parseStagedChanges = __split_t.parseStagedChanges; }

S.RULE_TEXT = 'G-6: a commit staging quarantine.json, a lint/*baseline*.json '
  + 'ratchet, the root .private-data-baseline.json ledger, a pin/ceiling file (source-pins, '
  + 'file-size.config, dynamic-requires, a4-known-lint-failures), or a checked-in golden file must contain ONLY such files '
  + '(plus tests/.deflake/ evidence logs) -- isolate ledger/ratchet/golden changes from behavior '
  + 'changes so a reviewer can trust the diff, except that a declaration ledger may ride with the '
  + 'files it declares, a per-project source pin with its own project, and a lint baseline whose '
  + 'declared hash_pins it only retargets with the pinned file it re-hashes. Split this into two '
  + 'commits, or use tools/regen-golden.sh / tools/deflake.sh to produce the isolated change.';

// Known checked-in golden files (tools/regen-golden.sh's TARGETS). Extend this list in
// lockstep with that script's case statements when a new golden is added.
S.GOLDEN_FILES = new Set([
  'packages/ctm/lint/route-golden.json',
  'packages/ctm/lint/ws-golden.json',
  'packages/ctm/lint/ws-client-live-golden.json',
  'packages/ctm/lint/ws-client-wake-golden.json',
  // The oversight ratchet --
  // the corpus metrics packages/ctm/bin/program-oversight-gate.js compares against and
  // rewrites under `--write-golden` (`bash tools/regen-golden.sh oversight-metrics`). It is a
  // projection of that gate's own corpus scripts, so it belongs here beside the other goldens.
  'packages/ctm/lint/oversight-metrics.json',
]);

// Companion rule:
// a golden is a projection of source. When a commit changes the source the golden projects
// (e.g. a WS message type added/removed under lib/ws/), the golden MUST change in the same
// commit -- the parity test (tests/ws-router-parity.test.js) and the capability census fail a
// snapshot where they disagree, in either commit order. So a golden may ride WITH the source
// files in its own scope; it still may not ride with unrelated files, and quarantine / lint
// baselines stay strictly isolated. The gate's own parity test is the proof the reviewer
// relies on instead of isolation.
S.GOLDEN_SOURCE_SCOPES = new Map([
  ['packages/ctm/lint/route-golden.json', ['packages/ctm/server.js', 'packages/ctm/lib/api/', 'packages/ctm/lib/api-router.js']],
  ['packages/ctm/lint/ws-golden.json', ['packages/ctm/server.js', 'packages/ctm/lib/ws/', 'packages/ctm/lib/ws-router.js']],
  ['packages/ctm/lint/ws-client-live-golden.json', ['packages/ctm/public/']],
  ['packages/ctm/lint/ws-client-wake-golden.json', ['packages/ctm/public/']],
  // Mirrors tools/regen-golden.sh's `oversight-metrics` scope (the same lockstep note above): the
  // three scripts whose scan the ratchet projects -- the census walker, the gate that compares and
  // writes it, and the fixture corpus the gate's own tests scan. A deliberate metric change may
  // therefore ride with them, exactly like the route/ws goldens ride with their router sources.
  ['packages/ctm/lint/oversight-metrics.json', [
    'packages/ctm/bin/program-oversight-census.js',
    'packages/ctm/bin/program-oversight-gate.js',
    'packages/ctm/bin/program-oversight-fixture.js',
  ]],
]);

// The private-data scanner's reviewed-findings ledger sits at the REPOSITORY ROOT, not under a
// `lint/` segment, so the segment test below would never see it. It is still a reviewed-findings
// ratchet in the G-6 sense (regenerated as a whole by `node tools/check-private-data.js
// --print-baseline`, reviewed entry by entry), so it is named here explicitly -- and only at that
// exact root path, so a same-named file elsewhere is not silently admitted.


// The freeze-ledger exception: the generated
// file-size freeze ledger is NOT a G-6 ratchet. A split commit legitimately lowers the entries for
// the files its shard shrank, and that lowering must be able to ride WITH the split's source files
// (isolation would force a second commit for every split). What is refused, in ANY commit, is
// growth: a new entry or a raised value. The proof is the staged diff body, exactly like the
// key-move check below (`isLintBaseline` deliberately stays false here — the name has no "baseline"
// in it, so the freeze ledger never falls into the isolated-ratchet path).


// The THIRD
// exemption. A split commit carries the entry rewrite, the new part/init files, the manifest, the
// plan AND every path-keyed ledger edit the move implies. Refusing it would force the gate
// to fail between two commits -- the new part files carry silent-catch/flag-read/session-access
// counts with no baseline row, because a count-keyed lint holds an unlisted file to ceiling 0.
//
// Note: the commit MESSAGE is NOT readable at pre-commit time. githooks(5)
// runs pre-commit BEFORE git obtains the message (tools/commit-msg-hook.sh lines 3-5 say the same), so
// `$GIT_DIR/COMMIT_EDITMSG` there still holds the PREVIOUS commit's text. The pre-commit half
// therefore identifies a split commit from the STAGED SET alone: a staged
// `lint/split-manifests/<slug>.json` names its entry (`manifest.entry`, the file tools/split-file.js
// apply writes), and `planPathFor(entry)` must be staged alongside it. The proof is then unchanged:
// `node tools/split-file.js verify --staged --plan <lint/split-plans/<slug>.json>` in this tree, and
// only exit 0 admits the commit's ledger half. No message is read on this path.
//
// The message half lives in its own CLI mode, which the commit-msg hook runs at the one point where
// the message and the staged file list are both available:
//
//     node tools/check-isolated-commit.js --check-commit-message <msgFile> --staged-files <listFile>
//
// There the message's LAST paragraph must carry
//
//     Split-File: <entryRelPath> plan=<64 hex sha256 of the staged plan file>
//
// Without the trailer, or on any verify failure, the ordinary isolation rule is unchanged, and the
// freeze-ledger lower-or-remove rule still runs FIRST and still applies inside a split commit.


// The manifest directory tools/split-file/emit-cjs.js writes to (its MANIFEST_DIR).


{ const __split_t = require('../../check-isolated-split-move')({
  MANIFEST_DIR, planPathFor: isFreeze.planPathFor, stagedBytes: isFreeze.stagedBytes, parentBytes: isFreeze.parentBytes, isSafeRepoRelative: isFreeze.isSafeRepoRelative, isSplitManifest: isFreeze.isSplitManifest,
}); S.SPLIT_MOVE_RULE = __split_t.SPLIT_MOVE_RULE; S.splitMoveSubstitutions = __split_t.splitMoveSubstitutions; S.splitMoveProof = __split_t.splitMoveProof; S.orphanedSplitMoves = __split_t.orphanedSplitMoves; S.splitMoveRefusal = __split_t.splitMoveRefusal; S.stagedStatusRows = __split_t.stagedStatusRows; }

// hash-pin retarget companion rule (see
// tools/check-isolated-hash-pin.js). A lint baseline declaring `hash_pins` whose only staged change is
// retargeting a pin to the staged bytes of the file it names (plus a new reason-* row) may ride with
// any co-staged file, exactly like the key-move-only ledgers. Its readers are injected so the rule
// lives in its own sibling module (this file is at its size budget) with no import cycle.
{ const __split_t = require('../../check-isolated-hash-pin.js')({
  isLintBaseline: isFreeze.isLintBaseline, isGoldenFile: isFreeze.isGoldenFile, isSourcePins: isFreeze.isSourcePins, isQuarantineLedger: isFreeze.isQuarantineLedger, isStagedDeletion: isFreeze.isStagedDeletion, stagedBytes: isFreeze.stagedBytes, parentBytes: isFreeze.parentBytes, privateDataBaseline: PRIVATE_DATA_BASELINE,
}); S.HASH_PIN_RULE = __split_t.HASH_PIN_RULE; S.isHashPinRetargetOnlyLedger = __split_t.isHashPinRetargetOnlyLedger; S.hashPinRetargetLedgers = __split_t.hashPinRetargetLedgers; }

// The proof of a RECORDED maintained browser-split edit (see tools/check-isolated-split-record.js).
// Loaded lazily (only when the ledger is staged) so a copy of this checker without the module still
// works for every other commit; a missing module on a staged ledger throws, which refuses (fail closed).


// Count ceilings and pins that are NOT named `*baseline*.json`, so the segment walk in
// `isLintBaseline` above never sees them: the hand-reviewed declaration ledger of dynamic
// require/import() sites, and the per-project source pins / file-size ceilings. The open-source
// destination enforces this stricter G-6 set; the same set is applied here with tools' paths.
//
// `tools/a4-known-lint-failures.txt` is the A4 lane's known-failure ceiling; `lint/source-pins.json`
// and the per-project pins / ceilings are covered by the segment test in `isRatchetFile` below.
S.RATCHET_FILES = new Set([
  'tools/a4-known-lint-failures.txt',
  'tests/dynamic-requires.json',
  'lint/file-size.config.json',
]);

// Companion scopes. Two of the ratchet files above are
// a PROJECTION of source, exactly like a checked-in golden, so isolation would force the gate to
// fail between two commits: `tools/test-impact-graph.js` calls a declaration whose code is not there
// yet "stale" (and still fails a site the ledger has not declared), and `tools/source-pin-lint.js`
// asserts the content of its own project's files. Each may therefore ride with the source it
// projects -- and with NOTHING else:
//
//   - the declaration ledger may ride with the files its own `sites[].file` entries name, read from
//     the STAGED bytes and from HEAD, so a declaration REMOVAL rides with the code removal it
//     follows;
//   - a per-project `lint/source-pins.json` may ride with files under its owning project directory
//     (the directory that holds its `lint/` segment);
//   - `file-size.config.json` (root and per-project) gets NO scope: a solo commit is green, so it
//     stays strictly isolated.


// The rAF site baseline (packages/ctm/bin/raf-site-lint.js) refuses a row whose site is gone
// ("stale baseline row ... remove it in a G-6 isolated commit") and a site with no row. So the
// commit that deletes a listed site, and a baseline-only commit dropping its row, are each red
// instead. A REMOVAL-ONLY baseline
// diff -- the staged rows HEAD's rows in order with some deleted, byte-equal row for row, header
// unchanged -- may ride with code in the owning project of the files its removed rows name. The raf
// lint in the same gate is the proof each removed row is stale: a row dropped while its site lives
// fails it as unlisted.


// A *baseline*.json whose staged diff only RETARGETS keys --
// `"server.js::f": 50` removed, `"lib/api/x.js::f": 50` added at the same count and function
// suffix, or a key removed outright -- is the ledger half of a move-only shard commit, not a
// behaviour change. Git cannot rename-detect it (the key lives inside the JSON text), so the
// proof comes from the diff body: every added key must pair with a distinct removed key of the
// same count whose file part differs; every other +/- line (a value change, a brand-new key,
// a reason-* row) disqualifies the ledger.


if (S.__require.main === S.__module) pmergeCommit.main();

S.__module.exports = {
  parseSplitTrailer: isFreeze.parseSplitTrailer,
  planPathFor: isFreeze.planPathFor,
  isSplitManifest: isFreeze.isSplitManifest,
  detectSplitCommit: isFreeze.detectSplitCommit,
  testFamilyRelocations: isFreeze.testFamilyRelocations,
  stagedBytes: isFreeze.stagedBytes,
  splitVerifyResult: isFreeze.splitVerifyResult,
  splitMoveSubstitutions: S.splitMoveSubstitutions,
  splitMoveProof: S.splitMoveProof,
  orphanedSplitMoves: S.orphanedSplitMoves,
  stagedStatusRows: S.stagedStatusRows,
  SPLIT_MOVE_RULE: S.SPLIT_MOVE_RULE,
  isHashPinRetargetOnlyLedger: S.isHashPinRetargetOnlyLedger,
  hashPinRetargetLedgers: S.hashPinRetargetLedgers,
  HASH_PIN_RULE: S.HASH_PIN_RULE,
  releaseFence: isFreeze.releaseFence,
  checkCommitMessage: isFreeze.checkCommitMessage,
  MANIFEST_DIR,
  SPLIT_TRAILER,
  unchangedCtmRelocations: pmergeCommit.unchangedCtmRelocations,
  stagedCtmRelocations: pmergeCommit.stagedCtmRelocations,
  stagedRelocations: pmergeCommit.stagedRelocations,
  keyMoveOnlyLedgers: pmergeCommit.keyMoveOnlyLedgers,
  isKeyMoveOnlyDiff: pmergeCommit.isKeyMoveOnlyDiff,
  isRenameRetargetOnlyLedger: pmergeCommit.isRenameRetargetOnlyLedger,
  stagedIdenticalRenames: pmergeCommit.stagedIdenticalRenames,
  retargetRenamedPaths: pmergeCommit.retargetRenamedPaths,
  parseKeyLine: pmergeCommit.parseKeyLine,
  RULE_TEXT: S.RULE_TEXT,
  GOLDEN_FILES: S.GOLDEN_FILES,
  PRIVATE_DATA_BASELINE,
  isQuarantineLedger: isFreeze.isQuarantineLedger,
  isLintBaseline: isFreeze.isLintBaseline,
  isFreezeLedger: isFreeze.isFreezeLedger,
  isFreezeSplitRelocationDiff: isFreeze.isFreezeSplitRelocationDiff,
  freezeWithinParents: isFreeze.freezeWithinParents,
  freezeWithinBound: isFreeze.freezeWithinBound,
  emittedFreezeKeysFor: isFreeze.emittedFreezeKeysFor,
  freezeLedgerRaises: isFreeze.freezeLedgerRaises,
  parseFreezeDiff: isFreeze.parseFreezeDiff,
  isFreezeLowerOrRemoveDiff: isFreeze.isFreezeLowerOrRemoveDiff,
  freezeLedgerRaises: isFreeze.freezeLedgerRaises,
  FREEZE_LEDGER_RULE,
  isGoldenFile: isFreeze.isGoldenFile,
  isRatchetFile: isFreeze.isRatchetFile,
  RATCHET_FILES: S.RATCHET_FILES,
  DYNAMIC_REQUIRES_LEDGER,
  RAF_SITE_BASELINE,
  isSourcePins: isFreeze.isSourcePins,
  owningProjectDir: isFreeze.owningProjectDir,
  declaredDynamicRequireFiles: isFreeze.declaredDynamicRequireFiles,
  ratchetCompanionScope: isFreeze.ratchetCompanionScope,
  isCompanionRatchet: isFreeze.isCompanionRatchet,
  isCompanionGolden: isFreeze.isCompanionGolden,
  GOLDEN_SOURCE_SCOPES: S.GOLDEN_SOURCE_SCOPES,
  isSensitive: isFreeze.isSensitive,
  isDeflakeEvidence: isFreeze.isDeflakeEvidence,
  classifyFiles: isFreeze.classifyFiles,
  checkIsolatedCommit: isFreeze.checkIsolatedCommit,
  mergeCommitInProgress: pmergeCommit.mergeCommitInProgress,
  listStagedFiles: pmergeCommit.listStagedFiles,
  resolveFiles: pmergeCommit.resolveFiles,
  main: pmergeCommit.main,
};