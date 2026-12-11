// @a4-section auto-quarantine/parts/01-ledger-tree -- moved verbatim from ../../auto-quarantine.js (V lines 463-542) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
let EXPORT_LAYOUT_DEST, LEDGER_REL, REF_PREFIX, destLedgerRel, fs, gitOrThrow, os, path, projectDirTable,
  revParseOrNull, runGitRaw;
srv.$mirrors({
  EXPORT_LAYOUT_DEST: (v) => { EXPORT_LAYOUT_DEST = v; }, LEDGER_REL: (v) => { LEDGER_REL = v; },
  REF_PREFIX: (v) => { REF_PREFIX = v; }, destLedgerRel: (v) => { destLedgerRel = v; }, fs: (v) => { fs = v; },
  gitOrThrow: (v) => { gitOrThrow = v; }, os: (v) => { os = v; }, path: (v) => { path = v; },
  projectDirTable: (v) => { projectDirTable = v; }, revParseOrNull: (v) => { revParseOrNull = v; },
  runGitRaw: (v) => { runGitRaw = v; },
});
// @a4-prelude-end

// The ONE blob-swap recipe BOTH the append and the release use — a temp index seeded from
// `tip`'s tree with exactly one path replaced by `blob`, then `write-tree`. No real index, no hook, no
// worktree (`auto-revert.js#buildRevert`'s recipe); by construction the commit built over it can change
// exactly `ledger`.
//
// Created and removed ASYNCHRONOUSLY: `bin/main-thread-lint.js` flags every new sync fs call under a
// project's `lib/` ("new unledgered sync-api"), and this module is new — `lib/landing/fix-request.js`
// made the same choice for its own directory reads.
//
// No `extra` paths any more: a release commit's whole-file pass receipts now ride the
// COMMIT MESSAGE as `Whole-File-Pass-Receipt:` trailers, so the tree holds only the one ledger and the
// Classifier's `isDeflakeEvidence` exemption is no longer needed for receipts.
async function writeLedgerTree(workdir, tip, ledger, blob) {
  const scratch = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'land-quarantine-'));
  const env = { GIT_INDEX_FILE: path.join(scratch, 'index') };
  try {
    gitOrThrow(workdir, ['read-tree', tip], { env });
    // `--add`: the ledger is usually a NEW path in the tip's tree; without it git refuses to insert a
    // path the index does not already carry ("cannot add to the index - missing --add option?").
    gitOrThrow(workdir, ['update-index', '--add', '--cacheinfo', `100644,${blob},${ledger}`], { env });
    return gitOrThrow(workdir, ['write-tree'], { env }).trim();
  } finally {
    try {
      await fs.promises.rm(scratch, { recursive: true, force: true });
    } catch (error) {
      /* expected: temp-index cleanup is best-effort — a leftover file under os.tmpdir() never affects
         the repository, whose real index and lock are untouched by construction */
    }
  }
}

// By construction (cacheinfo entries over `tip`'s tree), and asserted anyway: the built commit must
// change EXACTLY the one ledger. `tools/check-isolated-commit.js` is the authority this mirrors.
function changesOnlyLedger(workdir, commit, ledger) {
  const diff = runGitRaw(workdir, ['diff-tree', '--no-commit-id', '--name-only', '-r', commit]);
  const changed = String(diff.stdout || '').split('\n').map((line) => line.replace(/\r$/, '')).filter(Boolean);
  const want = new Set([ledger]);
  return diff.status === 0 && changed.length === want.size && changed.every((path) => want.has(path));
}

// ONE fix request can hold entries for MORE than one ledger (a ctm red and a memda red in the
// same decision), so the ref and the branch must be keyed by the ledger too — one decision, two commits,
// two refs, two jobs. The project id comes from the layout table, never from the path's spelling.
//
// A per-destination ledger gets its OWN ref-suffix id (`dest-oss`), so a decision carrying both a
// root tools red and an export-layout red can never collide on the ref the tools root ledger owns. The
// id is ref-safe (git forbids `:` in a ref name) even though `ledgerFor`'s `project` label reads
// `dest:oss`.
function projectOfLedger(ledger, root) {
  const destLedger = destLedgerRel();
  if (destLedger && ledger === destLedger) return `dest-${EXPORT_LAYOUT_DEST}`;
  for (const [project, dir] of projectDirTable(root)) {
    if (ledger === `${dir}/${LEDGER_REL}`) return project;
  }
  return 'root';
}

// `<fixRequestId>-<project>`: the one ref/branch name a single (decision, ledger) pair owns. `root` is
// the VERIFIED repository root (see projectDirTable).
function refSuffix(fixRequestId, ledger, root) {
  return `${fixRequestId}-${projectOfLedger(ledger, root)}`;
}

// The cap on re-quarantines for one (decision, ledger) pair, and the suffix spelling. A ref
// that exists but whose job FAILED is not proof of coverage, so the queue builds again under `-r<N>`; the
// cap keeps a persistently-broken ledger from growing refs without bound (`exists_exhausted` past it).
const REQUARANTINE_MAX = 5;
function requarantineSuffix(baseSuffix, n) {
  return `${baseSuffix}-r${n}`;
}

// The first free `-r<N>` ref in `2..REQUARANTINE_MAX`, or null when every one is taken.
function firstFreeRequarantineRef(workdir, baseSuffix) {
  for (let n = 2; n <= REQUARANTINE_MAX; n += 1) {
    const ref = `${REF_PREFIX}/${requarantineSuffix(baseSuffix, n)}`;
    if (revParseOrNull(workdir, ref) === null) return ref;
  }
  return null;
}
// @a4-epilogue-begin
srv.$provide({
  get writeLedgerTree() { return writeLedgerTree; }, get changesOnlyLedger() { return changesOnlyLedger; },
  get projectOfLedger() { return projectOfLedger; }, get refSuffix() { return refSuffix; },
  get REQUARANTINE_MAX() { return REQUARANTINE_MAX; },
  get firstFreeRequarantineRef() { return firstFreeRequarantineRef; },
}, 'ffffcf');
}; // @a4-epilogue-end
