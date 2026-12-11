'use strict';
const S = require('../state');
const pmergeCommit = require('./02-merge-commit');
const path = require('node:path');
const crypto = require('node:crypto');
const PRIVATE_DATA_BASELINE = '.private-data-baseline.json';
const FREEZE_LEDGER_RULE = 'freeze ledger may only lose entries or lower values; a split commit may move frozen lines onto the files its manifest emitted, never grow the total';
const SPLIT_TRAILER = /^Split-File:\s+(\S+)\s+plan=([0-9a-f]{64})\s*$/;
const SPLIT_RECORDS_LEDGER = 'lint/split-records.jsonl';
const DYNAMIC_REQUIRES_LEDGER = 'tests/dynamic-requires.json';
const RAF_SITE_BASELINE = 'packages/ctm/lint/raf-site-baseline.json';



function inScope(file, scopes) {
  return scopes.some((scope) => (scope.endsWith('/') ? file.startsWith(scope) : file === scope));
}

// A golden whose source scope is also staged is a regenerated companion of that source change,
// not an isolated ledger edit.
function isCompanionGolden(file, files) {
  const scopes = S.GOLDEN_SOURCE_SCOPES.get(file);
  if (!scopes) return false;
  return files.some((other) => other !== file && inScope(other, scopes));
}

function isQuarantineLedger(file) {
  return path.basename(file) === 'quarantine.json';
}

function isLintBaseline(file) {
  if (file === PRIVATE_DATA_BASELINE) return true;
  const parts = file.split('/');
  const idx = parts.lastIndexOf('lint');
  if (idx === -1 || idx === parts.length - 1) return false;
  const name = parts[parts.length - 1];
  return name.includes('baseline') && name.endsWith('.json');
}

function isFreezeLedger(file) {
  const parts = file.split('/');
  const idx = parts.lastIndexOf('lint');
  if (idx === -1 || idx === parts.length - 1) return false;
  return parts[parts.length - 1] === 'file-size-freeze.json';
}

// Every +/- line of a freeze-ledger diff must be a `"<rel>": <lines>` key line (KEY_LINE, the same
// regex used below); anything else (a reflowed brace/comma) disqualifies the diff outright.
function parseFreezeDiff(diff) {
  const removed = [];
  const added = [];
  const rawTexts = new Map();
  for (const raw of String(diff).split('\n')) {
    if (!raw) continue;
    const marker = raw[0];
    if (marker !== '+' && marker !== '-') continue;
    if (raw.startsWith('+++') || raw.startsWith('---')) continue;
    const parsed = pmergeCommit.parseKeyLine(raw.slice(1));
    if (!parsed) return null;
    rawTexts.set(parsed, raw.slice(1).trim());
    (marker === '-' ? removed : added).push(parsed);
  }
  // Removing the last entries can reflow an unchanged row's terminal comma. Cancel only
  // comma-only pairs; same-format rows must still face the strict lowering checks below.
  for (let index = added.length - 1; index >= 0; index--) {
    const candidate = added[index];
    const text = rawTexts.get(candidate);
    const partner = removed.findIndex((gone) => gone.key === candidate.key
      && gone.count === candidate.count
      && rawTexts.get(gone) !== text
      && rawTexts.get(gone).replace(/,$/, '') === text.replace(/,$/, ''));
    if (partner === -1) continue;
    removed.splice(partner, 1);
    added.splice(index, 1);
  }
  return { removed, added };
}

// Lower-or-remove only: every added key must have a removed partner at the same key with a strictly
// SMALLER value, and a removed key with no partner is a plain removal. A brand-new key or a raise
// disqualifies the diff.
function isFreezeLowerOrRemoveDiff(diff) {
  const parsed = parseFreezeDiff(diff);
  if (!parsed) return false;
  const removed = [...parsed.removed];
  for (const candidate of parsed.added) {
    const partner = removed.findIndex((gone) => gone.key === candidate.key && candidate.count < gone.count);
    if (partner === -1) return false;
    removed.splice(partner, 1);
  }
  return true;
}

// As amended for split output: inside a SPLIT COMMIT the ledger may MOVE frozen lines.
// An added key is admitted when it names a file the staged manifest emitted (`emittedKeys`, in the
// ledger's own key spelling) -- the container that stays over the cap, or a part that holds one
// function longer than the cap -- and the ledger's TOTAL never grows: the sum of every added or
// re-added value is at most the sum of every removed or lowered one. Any other added key is still a
// refused raise.
function isFreezeSplitRelocationDiff(diff, emittedKeys) {
  const parsed = parseFreezeDiff(diff);
  if (!parsed) return false;
  const removed = [...parsed.removed];
  let removedTotal = 0;
  let addedTotal = 0;
  for (const gone of parsed.removed) removedTotal += gone.count;
  for (const candidate of parsed.added) {
    addedTotal += candidate.count;
    if (emittedKeys.has(candidate.key)) continue;
    const partner = removed.findIndex((gone) => gone.key === candidate.key && candidate.count < gone.count);
    if (partner === -1) return false;
    removed.splice(partner, 1);
  }
  return addedTotal <= removedTotal;
}

// By merge, the FALLBACK rule: a merged ledger is lower-or-remove-only in substance when
// every staged key is carried by at least one parent and never above the SMALLEST value a parent
// carries for it -- the merge admits no frozen line neither parent admitted, and un-lowers nothing
// either parent lowered. A key no parent carries is a raise (a split performed BY the merge proves
// it through its own staged manifest instead); an unreadable ledger is never evidence.
//
// The merge's admission bound is NOT this rule but the three-way ceiling: the ledger merge driver's
// own output for (merge base, HEAD, MERGE_HEAD), computed by tools/freeze-merge-bound.js
// (freezeWithinBound below). Min-over-parents
// is kept as the fallback the checks use when no bound can be computed at all -- no single merge base
// (octopus/criss-cross), an unreadable or non-JSON blob, or a ceiling conflict.
function freezeWithinParents(stagedText, parentTexts) {
  const files = (text) => {
    try {
      const document = JSON.parse(text);
      return document && document.files && typeof document.files === 'object' ? document.files : null;
    } catch { return null; /* expected: not a ledger */ }
  };
  const staged = files(stagedText);
  const parents = (parentTexts || []).map(files).filter(Boolean);
  if (!staged || !parents.length) return false;
  for (const [key, count] of Object.entries(staged)) {
    const carried = parents.map((parent) => parent[key]).filter((value) => Number.isInteger(value));
    if (!carried.length || !Number.isInteger(count) || count > Math.min(...carried)) return false;
  }
  return true;
}

// The staged ledger against the merge bound (tools/freeze-merge-bound.js): every key it carries must be
// one the bound carries, at or below the bound's value. A key the bound omits was added by neither
// parent's admitted ledger, so it is a raise here -- a split performed BY this merge proves its new
// keys through its own staged manifest instead (the split-commit path in freezeLedgerRaises, unchanged). An
// unparsable staged ledger is never evidence, so it is refused too.
function freezeWithinBound(stagedText, boundFiles) {
  if (!boundFiles || typeof boundFiles !== 'object') return false;
  let staged;
  try {
    const document = JSON.parse(stagedText);
    staged = document && document.files && typeof document.files === 'object' && !Array.isArray(document.files)
      ? document.files
      : null;
  } catch {
    return false; /* expected: not a ledger -- an unreadable staged ledger is never evidence */
  }
  if (!staged) return false;
  for (const [key, count] of Object.entries(staged)) {
    if (!Number.isInteger(count) || !Object.hasOwn(boundFiles, key) || count > boundFiles[key]) return false;
  }
  return true;
}

// The manifest lists repo-relative files; a project ledger (`packages/ctm/lint...`) keys its
// entries relative to the project, the root ledger (`lint/...`) relative to the repo.
function emittedFreezeKeysFor(ledgerFile, manifestFiles) {
  const projectDir = path.posix.dirname(path.posix.dirname(ledgerFile));
  const keys = new Set();
  for (const file of manifestFiles || []) {
    const rel = projectDir === '.' ? file : path.posix.relative(projectDir, file);
    if (rel && !rel.startsWith('..')) keys.add(rel);
  }
  return keys;
}

// Files whose staged freeze-ledger diff is not lower-or-remove-only. A diff that cannot be read at
// all is never evidence of a lowering, so the file is reported (never silently admitted).
function freezeLedgerRaises(cwd = process.cwd(), files = pmergeCommit.listStagedFiles(cwd), options = {}) {
  const raising = [];
  // A staged split manifest names the files the split emitted; only those may receive moved
  // frozen lines. An unreadable manifest is detectSplitCommit's `reason`, reported there.
  let manifestFiles = [];
  const split = detectSplitBatch(files, { cwd, ...options });
  if (split && !split.reason) {
    try {
      manifestFiles = (split.splits || [split]).flatMap(item => {
        const manifest = JSON.parse(stagedBytes(item.manifestPath, { cwd, ...options }) || 'null');
        return manifest && Array.isArray(manifest.files) ? manifest.files : [];
      });
    } catch {
      manifestFiles = []; /* expected: detectSplitBatch refuses an unparsable manifest on its own */
    }
  }
  for (const file of files) {
    if (!isFreezeLedger(file)) continue;
    // Parent commits already proved their relocations. Like inherited split manifests,
    // an identical ledger is not a new ratchet edit by this merge; changed bytes still
    // go through the lowering/relocation checks below. One exception: taking ONE parent's ledger
    // verbatim can un-lower a value the OTHER parent lowered, so when the three-way bound
    // (tools/freeze-merge-bound.js) is computable the inherited bytes must also sit within it
    // (no bound keeps the inherit as before).
    if (options.mergeCommit === true && inheritedFromParent(file, { cwd, ...options })) {
      const inheritedBound = S.freezeMergeBound({ cwd, spec: file, git: options.git });
      if (!inheritedBound || freezeWithinBound(stagedBytes(file, { ...options, cwd }), inheritedBound.files)) continue;
      raising.push(file);
      continue;
    }
    let diff;
    try {
      diff = S.execFileSync('git', ['diff', '--cached', '-U0', '--', file], {
        cwd,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      });
    } catch {
      raising.push(file); // HANDLE: an unreadable diff is never evidence of a lowering.
      continue;
    }
    if (!committedFileExists(cwd, 'HEAD', file)) continue; // bootstrap: nothing to compare against.
    // Bootstrap by merge: the ledger was measured on a branch while the other parent (main) kept
    // growing the frozen files; the merge that brings the ledger to that parent re-measures it, and
    // the lower-only rule holds from the landed commit on. Only a parent WITHOUT the ledger qualifies.
    // An explicit options.mergeCommit (both callers pass mergeCommitInProgress()) decides; only a caller
    // that says nothing falls back to probing MERGE_HEAD -- so `mergeCommit: false` never inherits.
    const isMerge = typeof options.mergeCommit === 'boolean'
      ? options.mergeCommit
      : pmergeCommit.mergeCommitInProgress(cwd, options.env || process.env);
    if (isMerge) {
      if (!committedFileExists(cwd, 'MERGE_HEAD', file)) continue;
      // By merge, both parents holding the ledger: the merge composes two admitted ledgers (the
      // other parent relocated frozen lines in its own split commits, this one lowered or removed
      // others), so the staged text may match neither parent and its diff against HEAD alone reads
      // as a raise. The admission bound is the three-way ceiling -- the ledger merge driver's own
      // output for (merge base, HEAD, MERGE_HEAD) via tools/freeze-merge-bound.js -- so a value that
      // parent admitted in its OWN commit is not read as a new raise here. Min-over-parents stays as
      // the fallback when no bound can be computed.
      const bound = S.freezeMergeBound({ cwd, spec: file, git: options.git });
      if (bound) {
        if (freezeWithinBound(stagedBytes(file, { ...options, cwd }), bound.files)) continue;
      } else {
        const parents = ['HEAD', 'MERGE_HEAD'].map((ref) => parentBytes(ref, file, { ...options, cwd }));
        if (freezeWithinParents(stagedBytes(file, { ...options, cwd }), parents)) continue;
      }
    }
    if (isFreezeLowerOrRemoveDiff(diff)) continue;
    const emitted = emittedFreezeKeysFor(file, manifestFiles);
    if (emitted.size && isFreezeSplitRelocationDiff(diff, emitted)) continue;
    raising.push(file);
  }
  return raising;
}

function committedFileExists(cwd, ref, file) {
  try {
    S.execFileSync('git', ['cat-file', '-e', `${ref}:${file}`], {
      cwd,
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    return true;
  } catch {
    return false;
  }
}

// Reject absolute paths and `..` so a trailer cannot point the check at a plan outside the tree.
function isSafeRepoRelative(value) {
  if (typeof value !== 'string' || !value) return false;
  if (path.isAbsolute(value) || value.startsWith('/') || value.startsWith('~')) return false;
  return !value.split('/').includes('..');
}

// The plan path the plan command writes by default (tools/split-file.js planCommand).
function planPathFor(entry) {
  const slug = String(entry).replace(/\//g, '-').replace(/\.[^.]*$/, '');
  return `lint/split-plans/${slug}.json`;
}

function parseSplitTrailer(message) {
  if (typeof message !== 'string' || !message.trim()) return null;
  const paragraphs = message.replace(/\r\n/g, '\n').trimEnd().split(/\n[ \t]*\n/);
  const last = paragraphs[paragraphs.length - 1] || '';
  for (const rawLine of last.split('\n')) {
    const match = SPLIT_TRAILER.exec(rawLine.trim());
    if (!match) continue;
    if (!isSafeRepoRelative(match[1])) return null;
    return { entry: match[1], plan: match[2] };
  }
  return null;
}

// A staged `lint/split-manifests/<slug>.json`. The manifest, not the message, is what names the
// entry at pre-commit time.
function isSplitManifest(file) {
  const parts = String(file).split('/');
  return parts.length === 3 && parts[0] === 'lint' && parts[1] === 'split-manifests'
    && parts[2].endsWith('.json');
}

// The staged bytes of `rel`: injected by a meta-test (`options.readStaged`), else `git show :<rel>`
// in this tree. `null` means the index does not hold that path.
function stagedBytes(rel, options = {}) {
  if (typeof options.readStaged === 'function') return options.readStaged(rel);
  try {
    return S.execFileSync('git', ['show', `:${rel}`], {
      cwd: options.cwd || process.cwd(),
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null; /* expected: a path the index does not hold */
  }
}

// The bytes of `rel` in commit `ref` (`git show <ref>:<rel>`): injected by a meta-test
// (`options.readParent(ref, rel)`). `null` means that commit does not hold the path.
function parentBytes(ref, rel, options = {}) {
  if (typeof options.readParent === 'function') return options.readParent(ref, rel);
  try {
    return S.execFileSync('git', ['show', `${ref}:${rel}`], {
      cwd: options.cwd || process.cwd(),
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null; /* expected: the parent does not hold that path */
  }
}

// A merge stages every manifest the other parent's split commits added. Each one was proven by
// `split-file.js verify --staged` in its own split commit, and the entry it names may have
// moved on since (main edited it, a later merge ported those edits into the fragments), so replaying
// its plan against the merged tree would refuse a proof that already held. A manifest the merge
// carries byte-identical from either parent is therefore not a split of THIS commit; a manifest the
// merge itself writes or edits still is, and still needs its proof and trailer.
function inheritedFromParent(rel, options = {}) {
  const staged = stagedBytes(rel, options);
  if (staged === null || staged === undefined) return false;
  return ['HEAD', 'MERGE_HEAD'].some((ref) => parentBytes(ref, rel, options) === staged);
}

// A split whose metadata was RELOCATED -- a test tier move, the CTM directory rename --
// moves BOTH metadata files to the canonical name for the entry they now describe, and the producer's
// generated loader/state headers move with them. The filter below still reads such a manifest as
// a brand-new split (its plan is staged, its `verify --staged` would replay a plan against an
// already-split loader), so the proof that the staged pair is only the HEAD pair with moved paths
// substituted lives in tools/split-file/metadata-relocation.js. What this adapter supplies is the
// staged raw change list the rest of this file already builds -- `git diff --cached --raw --no-abbrev
// -z --find-renames=100%`, parsed ONCE per proof by the shared strict parser
// (parseStagedChanges: R100 for the untouched emitted files, D/A for the two whose headers the
// producer regenerates) -- plus injected HEAD / index readers. An unreadable or unparsable diff is
// `null`, which the proof reads as "cannot prove" -- an injected reader that THROWS (a faulted
// fixture) is that same `null`: the manifest then stays a split owing its existing verify proof and
// trailer, and the hook never crashes on it.
function stagedRawChanges(options = {}) {
  if (typeof options.readRawRenames === 'function') {
    try {
      return S.parseStagedChanges(options.readRawRenames());
    } catch {
      return null; /* expected: a fixture's raw reader faulted -- the proof cannot run, so the manifest
                      keeps the ordinary split proof and trailer rather than crashing the hook */
    }
  }
  try {
    return S.parseStagedChanges(S.execFileSync('git', [
      'diff', '--cached', '--raw', '--no-abbrev', '-z', '--find-renames=100%',
    ], { cwd: options.cwd || process.cwd(), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch {
    return null; /* expected: no repository or no index -- the relocation proof cannot run here */
  }
}

// The relocation proof reads HEAD (the manifest/plan pair the commit relocated FROM) and the index. It
// never reads MERGE_HEAD: inheriting a split from the other parent is the separate split-inheritance rule above,
// and only an explicit `options.mergeCommit === true` reaches it.
function isProvedMetadataRelocation(manifestPath, options = {}) {
  const changes = stagedRawChanges(options);
  if (!changes) return false;
  return S.isSplitMetadataRelocation({
    manifestPath,
    readStaged: (rel) => stagedBytes(rel, options),
    readHead: (rel) => parentBytes('HEAD', rel, options),
    changes,
    planPathFor,
    retargetRenamedPaths: pmergeCommit.retargetRenamedPaths,
  });
}

// detectSplitCommit(files, options) -> null | { entry, plan, manifestPath } | { reason }
// The staged manifest names the entry; the plan is the default path `split-file.js plan` writes
// (tools/split-file.js planCommand). A manifest that cannot be read or names no usable entry is a
// `reason`, never a silent pass. Only an explicit `options.mergeCommit === true` (the caller read
// MERGE_HEAD) drops manifests inherited from a parent; ambient merge state never leaks in.
// A manifest the commit DELETES is an un-split (the entry goes back to one file), not a split to
// prove: the index holds no bytes for it, so it is skipped rather than read as unreadable.
// One more skip, below: a manifest whose staged pair is proved to be a RELOCATION of the
// HEAD pair is not this commit's split at all. Every other changed or new manifest is untouched by
// that rule and keeps the existing proof and trailer.
function isStagedDeletion(rel, options = {}) {
  if (typeof options.isStagedDeletion === 'function') return options.isStagedDeletion(rel);
  try {
    return S.execFileSync('git', ['diff', '--cached', '--no-renames', '--name-only', '--diff-filter=D', '--', rel], {
      cwd: options.cwd || process.cwd(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).split('\n').includes(rel);
  } catch {
    return false; /* expected: no repository or no index -- the manifest is then read as before */
  }
}

function detectSplitCommit(files, options = {}) {
  const manifestPath = files.filter(isSplitManifest)
    .filter((file) => !isStagedDeletion(file, options))
    .filter((file) => options.mergeCommit !== true || !inheritedFromParent(file, options))
    .find((file) => !isProvedMetadataRelocation(file, options));
  if (!manifestPath) return null;
  const text = stagedBytes(manifestPath, options);
  if (text === null || text === undefined) {
    return { reason: `staged split manifest cannot be read: ${manifestPath}` };
  }
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch (error) {
    return { reason: `staged split manifest is not valid JSON (${manifestPath}): ${error.message}` };
  }
  const entry = manifest && typeof manifest.entry === 'string' ? manifest.entry : '';
  if (!entry || !isSafeRepoRelative(entry)) {
    return { reason: `staged split manifest names no usable entry: ${manifestPath}` };
  }
  return { entry, plan: planPathFor(entry), manifestPath };
}

// A tier move is not a new source split. Reproduce it from committed metadata AND every
// committed/staged member tuple; never infer admission from a rename or a trailer alone.
function testFamilyRelocations(files, options = {}) {
  const admitted = new Set();
  const deleted = files.filter(file => isSplitManifest(file) && isStagedDeletion(file, options));
  if (!deleted.length) return admitted;
  const { metadataPaths, deriveRelocation, tierMapping, assertNoSiblingOwnership, hash,
    createMetadataReader, readMetadataCatalog, blobOid } = require('../../split-file/relocate-test-family');
  const reader = createMetadataReader(options);
  const { tuple, raw, textAt } = reader;
  for (const file of files.filter(isSplitManifest).filter(file => !isStagedDeletion(file, options))) {
    for (const gone of deleted) {
      try {
        const oldText = textAt('HEAD', gone), before = JSON.parse(oldText), after = JSON.parse(textAt(':', file));
        const old = metadataPaths(before.entry), next = metadataPaths(after.entry);
        if (gone !== old.manifest || file !== next.manifest) continue;
        const { move } = tierMapping(before.entry, after.entry), placements = new Set();
        const members = before.files.map(from => {
          const to = move(from), source = tuple('HEAD', from), target = tuple('HEAD', to), staged = tuple(':', to);
          if (Boolean(source) === Boolean(target)) throw new Error('ambiguous parent member');
          placements.add(source ? 'fresh' : 'already-moved');
          const prior = source || target;
          if (tuple(':', from) || !staged || staged.oid !== prior.oid || staged.mode !== prior.mode) throw new Error('member blob/mode changed');
          return { from, to, sha256: hash(raw(prior)), mode: prior.mode };
        });
        if (placements.size !== 1) continue;
        const reproduced = deriveRelocation({ version: 1, from: before.entry, to: after.entry, members }, textAt('HEAD', old.plan), oldText);
        const metadata = [...reproduced.deletes, ...Object.keys(reproduced.writes)];
        const owned = new Set(members.flatMap(row => [row.from, row.to])), scope = new Set([...metadata, ...owned]);
        if (!metadata.every(rel => files.includes(rel)) || !files.every(rel => scope.has(rel))) continue;
        if (!reproduced.deletes.every(rel => !tuple(':', rel) && tuple('HEAD', rel)?.mode === '100644')) continue;
        if (!Object.entries(reproduced.writes).every(([rel, text]) => !tuple('HEAD', rel)
          && tuple(':', rel)?.mode === '100644' && tuple(':', rel).oid === blobOid(Buffer.from(text), tuple(':', rel).oid))) continue;
        const head = readMetadataCatalog(reader, 'HEAD'), index = readMetadataCatalog(reader, ':');
        if (!head.owners.some(row => row.file === gone) || !index.owners.some(row => row.file === file)) continue;
        assertNoSiblingOwnership(head, new Set([gone]), owned);
        assertNoSiblingOwnership(index, new Set([file]), owned);
        if ([before.entry, after.entry].some(entry => {
          const sidecar = metadataPaths(entry).manifest.replace('/split-manifests/', '/split-positions/');
          return parentBytes('HEAD', sidecar, options) !== null || stagedBytes(sidecar, options) !== null;
        })) continue;
        admitted.add(file);
      } catch {
        // Expected: any non-exact/unsupported candidate goes through the ordinary split-commit path, never an exemption.
      }
    }
  }
  return admitted;
}

// Only one complete parent family is inheritance: matching individual metadata records
// across parents would conceal edited plans or bodies. The catalog still validates ownership.
function inheritedBrowserFamily(owner, reader, options) {
  const extra = owner.value.version === 3 && owner.value.kind === 'browser-classic' ? [] : owner.value.metadataFiles;
  if (options.mergeCommit !== true || !Array.isArray(owner.value.files)
      || !owner.value.files.includes(owner.value.entry) || !Array.isArray(extra)) return false;
  const { metadataPaths } = require('../../split-file/relocate-test-family');
  const files = [owner.file, metadataPaths(owner.value.entry).plan,
    ...extra, ...owner.value.files];
  if (new Set(files).size !== files.length) return false;
  return ['HEAD', 'MERGE_HEAD'].some(ref => {
    try {
      return files.every(file => {
        const staged = reader.tuple(':', file), parent = reader.tuple(ref, file);
        return staged && parent && staged.oid === parent.oid && staged.mode === parent.mode
          && reader.raw(staged).equals(reader.raw(parent));
      });
    } catch {
      return false; // Expected: unproven tuples still require ordinary split verification.
    }
  });
}

// Legacy injected text readers predate typed metadata and cannot supply a raw inventory.
// Keep their ordinary owner path; a typed candidate still requires authoritative tuples.
function browserMetadataSelection(files, options) {
  const changed = files.filter(isSplitManifest);
  if (!changed.length) return null;
  if (typeof options.readStaged === 'function' && typeof options.readTuple !== 'function'
      && typeof options.listManifests !== 'function') {
    const typed = changed.some(file => {
      try {
        const row = JSON.parse(stagedBytes(file, options));
        return row && (row.version === 2 || row.version === 3 || row.logical !== undefined || row.metadataFiles !== undefined);
      } catch { return false; /* legacy malformed owners retain their existing refusal */ }
    });
    return typed ? { reason: 'typed browser metadata requires an authoritative catalog', splits: [], records: new Set() } : null;
  }
  const { createMetadataReader, readMetadataCatalog, metadataPaths } = require('../../split-file/relocate-test-family');
  const reader = createMetadataReader(options), selected = new Map(), records = new Set();
  let index, head;
  try {
    index = readMetadataCatalog(reader, ':');
    // An ordinary legacy addition in an unborn repo has no HEAD catalog to consult.
    head = index.claims.size || index.errors.length || changed.some(file => isStagedDeletion(file, options))
      ? readMetadataCatalog(reader, 'HEAD') : { owners: [], claims: new Map(), records: new Map(), errors: [] };
  } catch (error) { return { reason: `invalid browser metadata catalog: ${error.message}`, splits: [], records }; }
  const select = owner => {
    const entry = owner.value.entry, plan = metadataPaths(entry).plan;
    let planText;
    try { planText = reader.textAt(':', plan); } catch { /* catalog already records invalid/missing metadata */ }
    selected.set(owner.file, { entry, plan, manifestPath: owner.file, planText });
  };
  for (const file of changed) {
    // The staged owner defines current members; HEAD is only a fallback for removed metadata.
    const candidates = [...(head.claims.get(file) || []), ...(index.claims.get(file) || [])];
    if (!candidates.length) continue;
    records.add(file);
    const owners = new Map(candidates.map(row => [row.file, row]));
    if (owners.size !== 1 || candidates.some(owner => index.ambiguousEntries?.has(owner.value.entry)
      || head.ambiguousEntries?.has(owner.value.entry))) return { reason: `ambiguous browser record owner: ${file}`, splits: [], records };
    const owner = [...owners.values()][0];
    if (!inheritedBrowserFamily(owner, reader, options)) select(owner);
  }
  for (const owner of index.owners) if ((owner.value.version === 2 || owner.value.version === 3) && changed.includes(owner.file)
      && !selected.has(owner.file) && !inheritedBrowserFamily(owner, reader, options)) select(owner);
  const errors = [...index.errors, ...head.errors];
  return { splits: [...selected.values()], records,
    reason: errors.length ? `invalid browser metadata catalog: ${errors.join('; ')}` : null };
}

// Preserve the single-plan API while requiring every new manifest in a batch to be proven.
function detectSplitBatch(files, options = {}) {
  const catalog = browserMetadataSelection(files, options);
  const relocated = testFamilyRelocations(files, options);
  const splits = [...(catalog?.splits || [])];
  for (const file of files.filter(isSplitManifest).filter(file => !relocated.has(file)
      && !catalog?.records.has(file) && !splits.some(item => item.manifestPath === file))) {
    const split = detectSplitCommit([file], options);
    if (!split) continue;
    if (split.reason) return catalog?.reason && splits.length ? { ...splits[0], splits, catalogReason: catalog.reason } : split;
    if (splits.some(prior => prior.entry === split.entry)) return { reason: `duplicate split entry: ${split.entry}` };
    splits.push(split);
  }
  if (catalog?.reason) return splits.length ? { ...splits[0], splits, catalogReason: catalog.reason } : { reason: catalog.reason };
  return splits.length > 1 ? { ...splits[0], splits } : splits[0] || null;
}

// A browser-iife family shares its runtime-closure records with the other browser-iife owners of
// its public/js directory (both of that cohort's owners are recorded together), so re-recording ONE
// of them only verifies with every cohort plan named: with one plan, verify reports the peer's
// unchanged records as BR-L8 conflicts. The peers are passed to verify only; they need no trailer.
function browserCohortPeers(splits, options = {}) {
  const kindOf = plan => { try { return JSON.parse(stagedBytes(plan, options) || 'null'); } catch { return null; /* expected: an unparsable plan is refused by verify itself */ } };
  const dirs = new Set(splits.map(item => kindOf(item.plan)).filter(row => row?.kind === 'browser-iife' && row.version === 2).map(row => path.posix.dirname(row.entry)));
  if (!dirs.size || typeof options.readStaged === 'function') return [];
  let listed = '';
  try {
    listed = S.execFileSync('git', ['ls-files', '--', 'lint/split-plans'], { cwd: options.cwd || process.cwd(), encoding: 'utf8' });
  } catch { return []; /* expected: no index -- verify then names only the staged plans, as before */ }
  const own = new Set(splits.map(item => item.plan));
  return listed.split('\n').filter(plan => plan.endsWith('.json') && !own.has(plan)).filter(plan => {
    const row = kindOf(plan);
    return row?.kind === 'browser-iife' && row.version === 2 && dirs.has(path.posix.dirname(row.entry));
  });
}

// The plan must be staged WITH its manifest, and then `split-file.js verify --staged` must
// reproduce every ledger the move implies. Only exit 0 admits the commit's ledger half.
function splitVerifyResult(split, options = {}) {
  const cwd = options.cwd || process.cwd();
  const splits = split.splits || [split];
  const planPath = split.plan || planPathFor(split.entry);
  for (const item of splits) {
    const planned = item.planText ?? stagedBytes(item.plan, options);
    if (planned === null || planned === undefined) return { ok: false,
      reason: `split commit stages ${item.manifestPath || 'a split manifest'} but not its plan ${item.plan}`
        + '\n  the plan is what verify re-derives the ledger edits from' };
  }
  const runner = options.runVerify || ((args) => S.spawnSync(
    options.nodeBin || process.execPath,
    [path.join(S.__dirname, 'split-file.js'), ...args],
    { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  ));
  const result = runner(['verify', '--staged', ...splits.flatMap(item => ['--plan', item.plan]),
    ...browserCohortPeers(splits, options).flatMap(plan => ['--plan', plan]),
    ...(options.mergeCommit === true ? ['--merge-original'] : [])]);
  if (result.status === 0 && split.catalogReason) return { ok: false, reason: split.catalogReason };
  if (result.status === 0) {
    return {
      ok: true,
      exemption: 'split-commit',
      entry: split.entry,
      plan: planPath,
      reason: `split commit admitted: split-file verify --staged reproduced ${planPath}`,
    };
  }
  return {
    ok: false,
    reason: `split commit failed its proof (${planPath}):\n${result.stdout || ''}${result.stderr ? `\n${result.stderr}` : ''}`,
  };
} // == check-isolated-split-record.js's constant

// The QUARANTINE RELEASE FENCE (tools/quarantine-release-guard.js): a
// commit whose staged diff REMOVES a quarantine-ledger entry is refused while the commit that added
// that entry is not yet an ancestor of `refs/landing/validated/main` (V). It lives in the commit-msg
// HALF for the same reason the split trailer does (see the split-trailer note in ../init/01.js): githooks(5)
// runs `pre-commit` before git obtains the message, so only this phase can honour the owner's
// `Quarantine-Release-Override: <words>` trailer -- a phase that cannot see the message must not
// refuse, or the documented override would be unreachable. `tools/install-hooks.sh` installs the
// commit-msg shim beside the pre-commit one, so every session commit runs it; the queue re-runs the
// same rule over a landed range (lib/landing/gate.js) so `--no-verify` cannot slip a release either.
//
// Loaded lazily, ONLY when a quarantine ledger is staged, so a copy of this checker without the module
// still works for every other commit; a missing module on a staged ledger throws, which refuses (fail
// closed) -- exactly like the record proof below.
function releaseFence(message, files, options = {}) {
  if (!files.some(isQuarantineLedger)) return { ok: true, skipped: true };
  return require('../../quarantine-release-guard.js').checkQuarantineRelease({
    cwd: options.cwd || process.cwd(),
    files,
    message,
  });
}

// The commit-msg half: the message must carry the trailer for exactly the split manifest this
// commit stages, with the sha256 of the PLAN FILE BYTES as staged (`git show :<plan>`), in the LAST
// paragraph. A non-split commit needs no trailer; a trailer on a non-split commit is refused.
function checkCommitMessage(message, files, options = {}) {
  const fence = releaseFence(message, files, options);
  if (!fence.ok) return fence;
  if (fence.notice) console.log(fence.reason);
  const split = detectSplitBatch(files, options);
  const trailer = parseSplitTrailer(message);
  if (!split) {
    if (trailer) return { ok: false, reason: 'Split-File trailer on a commit that stages no split manifest' };
    return { ok: true, reason: 'no split manifest staged -- no trailer required' };
  }
  if (split.reason || split.catalogReason) return { ok: false, reason: split.reason || split.catalogReason };
  // Split move: nothing was SPLIT by this commit -- an existing split's ledgers only followed its
  // files to their new path -- so the trailer is not required here either. The move proof is the same
  // one the pre-commit half applies (a trailer, if present, is neither required nor refused).
  if ((split.splits || [split]).length === 1 && S.splitMoveProof(split, options)) {
    return { ok: true, reason: `split move: no Split-File trailer required for ${split.plan} (G-6 split move)` };
  }
  const lastParagraph = typeof message === 'string' ? message.replace(/\r\n/g, '\n').trimEnd().split(/\n[ \t]*\n/).at(-1) : '';
  const trailers = (lastParagraph || '').split('\n').map(line => SPLIT_TRAILER.exec(line.trim()))
    .filter(Boolean).map(match => ({ entry: match[1], plan: match[2] }));
  const splits = split.splits || [split];
  for (const item of splits) {
    const planned = item.planText ?? stagedBytes(item.plan, options);
    if (planned === null || planned === undefined) return { ok: false,
      reason: `split commit stages ${item.manifestPath} but not its plan ${item.plan}` };
    const digest = crypto.createHash('sha256').update(planned).digest('hex');
    const required = `Split-File: ${item.entry} plan=${digest}`;
    if (!trailers.length) return { ok: false,
      reason: `this commit stages ${item.manifestPath}: its message must end with the trailer line\n${required}` };
    if (trailers.filter(value => value.entry === item.entry && value.plan === digest).length !== 1) {
      return { ok: false, reason: `Split-File trailer does not name this commit's split\n  required: ${required}` };
    }
  }
  if (trailers.length !== splits.length) return { ok: false, reason: 'unexpected or duplicate Split-File trailer' };
  return { ok: true, reason: `split-commit trailer verified (${split.plan})`, entry: split.entry, plan: split.plan };
}


function isGoldenFile(file) {
  return S.GOLDEN_FILES.has(file);
}

// Like `isLintBaseline`/`isFreezeLedger` above, the test is a segment walk: ANY directory holding
// a `lint/` segment matches, so every project's pins and ceilings are covered without naming each
// project (`packages/ctm/lint/source-pins.json`, `packages/agent/lint/source-pins.json`,
// `packages/installer/lint/file-size.config.json`, ...). The destination spells the same intent as a
// `/^packages\/[^/]+\/lint\/(source-pins|file-size\.config)\.json$/` regex because its projects live
// under `packages/`; tools' projects are top-level directories, so the lint segment is the seam
// both layouts share (and `tools/` holds the shared scripts).
function isRatchetFile(file) {
  if (S.RATCHET_FILES.has(file)) return true;
  const parts = String(file).split('/');
  const idx = parts.lastIndexOf('lint');
  if (idx === -1 || idx === parts.length - 1) return false;
  return /^(source-pins|file-size\.config)\.json$/.test(parts[parts.length - 1]);
}

function isSensitive(file) {
  return isQuarantineLedger(file) || isLintBaseline(file) || isGoldenFile(file) || isRatchetFile(file);
}

// tools/deflake.sh evidence logs are explicitly allowed alongside a sensitive-file
// commit (e.g. a new quarantine entry landing WITH the deflake log that justifies it).
function isDeflakeEvidence(file) {
  return /(^|\/)tests\/\.deflake\//.test(file);
}

// THE BATCH INTEGRATOR'S SPLIT, in
// the one place the G-6 rule already lives. `packages/ctm/lib/program/batch-integrate.js`
// splits a batch's changed files into "code + companion goldens" (the ONE batch commit) and "the
// isolated ledgers" (a SEPARATE follow-up commit on top) with EXACTLY the predicates the pre-commit
// half below enforces, so each of those two commits is admitted by its own hook.
//
// READ-ONLY and side-effect free: nothing is staged, no index is read. The integrator runs this as a
// subprocess (`node tools/check-isolated-commit.js --classify-json --files <csv>`) inside the repo
// BEING INTEGRATED, because it is that repo's own hook that will check the batch commit — and because
// the packaged runtime ships no repo-root tools/ tree, so lib/program/ can never load this file
// in-process.
function classifyFiles(files) {
  const list = (Array.isArray(files) ? files : []).map((file) => String(file)).filter(Boolean);
  const followup = new Set(list.filter((file) => isSensitive(file) && !isCompanionGolden(file, list)));
  return {
    batchFiles: list.filter((file) => !followup.has(file)),
    followupFiles: list.filter((file) => followup.has(file)),
  };
}

function isSourcePins(file) {
  const parts = String(file).split('/');
  const idx = parts.lastIndexOf('lint');
  if (idx === -1 || idx === parts.length - 1) return false;
  return parts[parts.length - 1] === 'source-pins.json';
}

// `packages/ctm/lint/source-pins.json` -> `packages/ctm`. A `lint/` at the repository
// root has no owning project directory, so it has no companion scope (tools has no such file).
function owningProjectDir(file) {
  const parts = String(file).split('/');
  const idx = parts.lastIndexOf('lint');
  if (idx <= 0) return null;
  return parts.slice(0, idx).join('/');
}

// The files a declaration ledger names, from the staged bytes and from HEAD. An unreadable or
// malformed ledger declares nothing -- never an admission (its own lint fails closed on it).
function declaredDynamicRequireFiles(file, options = {}) {
  const declared = new Set();
  for (const text of [stagedBytes(file, options), parentBytes('HEAD', file, options)]) {
    if (typeof text !== 'string' || !text) continue;
    let document;
    try {
      document = JSON.parse(text);
    } catch {
      continue; /* expected: an unparsable ledger declares nothing */
    }
    for (const site of Array.isArray(document?.sites) ? document.sites : []) {
      if (site && typeof site.file === 'string' && site.file) declared.add(site.file);
    }
  }
  return declared;
}

function rafBaselineRemovedRows(file, options = {}) {
  let staged;
  let head;
  try {
    staged = JSON.parse(stagedBytes(file, options) || 'null');
    head = JSON.parse(parentBytes('HEAD', file, options) || 'null');
  } catch {
    return null; /* expected: an unparsable baseline admits nothing (its own lint fails closed) */
  }
  if (!staged || !head || !Array.isArray(staged.sites) || !Array.isArray(head.sites)) return null;
  const header = (doc) => JSON.stringify({ ...doc, sites: undefined });
  if (header(staged) !== header(head)) return null;
  const headRows = head.sites.map((row) => JSON.stringify(row));
  const stagedRows = staged.sites.map((row) => JSON.stringify(row));
  if (stagedRows.length >= headRows.length) return null;
  const keptAt = new Set();
  let at = 0; // nothing added, edited or reordered
  for (const row of stagedRows) {
    while (at < headRows.length && headRows[at] !== row) at += 1;
    if (at === headRows.length) return null;
    keptAt.add(at);
    at += 1;
  }
  return head.sites.filter((row, i) => !keptAt.has(i));
}

// ratchetCompanionScope(file, files, options) -> null (no companion scope) | the Set of co-staged
// files this ratchet may ride with.
function ratchetCompanionScope(file, files, options = {}) {
  if (file === RAF_SITE_BASELINE) {
    const removed = rafBaselineRemovedRows(file, options);
    if (!removed || !removed.length) return null;
    const projects = new Set(removed.map((row) => String((row && row.file) || '').split('/')[0]).filter(Boolean));
    return new Set(files.filter((other) => other !== file && projects.has(other.split('/')[0])));
  }
  if (file === DYNAMIC_REQUIRES_LEDGER) {
    const declared = declaredDynamicRequireFiles(file, options);
    const scope = new Set(files.filter((other) => other !== file && declared.has(other)));
    // OR: a REMOVAL-ONLY ledger diff (same rows-in-order check as the rAF baseline) whose every
    // removed row names a file this same commit deletes may ride with ANY co-staged file. The
    // dynamic-require lint fails closed on any live undeclared site, so the removal hides nothing;
    // without this a multi-file code removal that must also touch the ownership registry, a
    // per-project lint config and a mirror test has no green commit order.
    const removed = rafBaselineRemovedRows(file, options);
    const removalOnly = Boolean(removed) && removed.length > 0
      && removed.every((row) => row && typeof row.file === 'string' && row.file
        && isStagedDeletion(row.file, options));
    if (removalOnly) {
      for (const other of files) if (other !== file) scope.add(other);
    }
    return scope;
  }
  if (isSourcePins(file)) {
    const owner = owningProjectDir(file);
    if (!owner) return null;
    return new Set(files.filter((other) => other !== file && other.startsWith(`${owner}/`)));
  }
  return null; // file-size.config.json (root and per-project): a solo commit is green.
}

// The per-file predicate, in the shape of `isCompanionGolden`: true when every co-staged file that
// would otherwise be an offender is inside this ratchet's companion scope.
function isCompanionRatchet(file, files, options = {}) {
  const scope = ratchetCompanionScope(file, files, options);
  if (!scope) return false;
  const outsiders = files.filter((other) => other !== file && !isSensitive(other) && !isDeflakeEvidence(other));
  return outsiders.length > 0 && outsiders.every((other) => scope.has(other));
}

function checkIsolatedCommit(files, options = {}) {
  files = files.filter((file) => !options.relocations?.has(file));
  // Split move (rule b) runs first: a file a HEAD manifest generated may not be renamed or
  // deleted without that manifest, whatever else the commit carries. The caller reads the staged
  // status rows (options.splitOrphanMoves); nothing here touches the index itself.
  // (The OLD path of a rename is NOT in `files`: `git diff --cached --name-only` prints only the new
  // one, so the status rows -- not the file list -- decide this rule.)
  const orphaned = options.splitOrphanMoves || [];
  if (orphaned.length) {
    return {
      ok: false,
      sensitive: files.filter((file) => isSensitive(file)),
      offenders: orphaned.map((item) => item.file),
      reason: S.splitMoveRefusal(orphaned),
    };
  }
  // Runs first: a freeze ledger that grew is refused whatever else the commit carries
  // (a raise is not "isolated", it is forbidden outright).
  const raisedFreeze = (options.freezeRaises || []).filter((file) => files.includes(file));
  if (raisedFreeze.length) {
    return {
      ok: false,
      sensitive: files.filter(isFreezeLedger),
      offenders: raisedFreeze,
      reason: `${FREEZE_LEDGER_RULE}\n  freeze ledger: ${raisedFreeze.join(', ')}`,
    };
  }
  const sensitive = files.filter((f) => isSensitive(f) && !isCompanionGolden(f, files)
    && !isCompanionRatchet(f, files, options));

  // The recorder's append-only ledger is the switch -- a RECORDED maintained edit cannot be
  // proved by the split-commit path (the split parent's entry is a loader), so `record --browser --verify-staged`
  // is its ONLY proof. With no ledger staged nothing changes here.
  if (files.includes(SPLIT_RECORDS_LEDGER)) {
    const proof = require('../../check-isolated-split-record.js').splitRecordResult({ runRecordVerify: options.runRecordVerify || ((args) => S.spawnSync(options.nodeBin || process.execPath,
      [path.join(S.__dirname, 'split-file.js'), ...args], { cwd: options.cwd || process.cwd(), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })) });
    if (proof.ok) return { ...proof, sensitive, offenders: [] };
    return { ok: false, sensitive, offenders: sensitive,
      reason: `${proof.reason}\n  the record exemption admits these files only when record --browser --verify-staged reproduces them` };
  }

  // The verified split commit. A staged split manifest -- not the commit
  // message, which git has not written yet at pre-commit time -- is the only thing that enables it,
  // and the proof is `split-file.js verify --staged` reproducing the ledger diff from the plan.
  // Checked before the `!sensitive.length` early return: the manifest itself is what asks for the
  // proof, whether or not it also stages a ratchet the G-6 rule would otherwise flag.
  const split = detectSplitBatch(files, options);
  if (split && split.reason) {
    return { ok: false, sensitive, offenders: sensitive, reason: split.reason };
  }
  if (split) {
    // Split move (rule a): an existing split whose files moved carries its ledgers with it, and
    // the proof is the substitution rather than a replayed plan (which needs the unsplit original).
    const moved = !split.catalogReason && (split.splits || [split]).length === 1 ? S.splitMoveProof(split, options) : null;
    if (moved) return { ...moved, sensitive, offenders: [] };
    const verified = splitVerifyResult(split, options);
    if (verified.ok) return { ...verified, sensitive, offenders: [] };
    return {
      ok: false,
      sensitive,
      offenders: sensitive,
      reason: `${verified.reason}\n  the split-commit exemption admits these files only when verify reproduces them`,
    };
  }
  if (!sensitive.length) {
    return { ok: true, sensitive, offenders: [], reason: 'no sensitive files staged -- G-6 does not apply' };
  }
  if (options.mergeCommit === true) {
    return {
      ok: true,
      sensitive,
      offenders: [],
      reason: 'merge commit integrates already-isolated parent histories -- G-6 remains enforced on ordinary parent commits',
    };
  }
  // A co-staged file admitted by a STAGED ratchet's companion scope is the projection that ratchet
  // documents, not an unrelated behaviour change riding along -- a mixed commit still names every
  // file the scope does not admit.
  const companions = new Set();
  for (const file of files) {
    for (const allowed of ratchetCompanionScope(file, files, options) || []) companions.add(allowed);
  }
  const offenders = files.filter((f) => !isSensitive(f) && !isDeflakeEvidence(f) && !companions.has(f));
  if (offenders.length) {
    return {
      ok: false,
      sensitive,
      offenders,
      reason: `${S.RULE_TEXT}\n  sensitive: ${sensitive.join(', ')}\n  also staged (not allowed): ${offenders.join(', ')}`,
    };
  }
  return { ok: true, sensitive, offenders: [], reason: 'isolated commit: only sensitive/evidence files staged' };
}
exports.inScope = inScope;
exports.isCompanionGolden = isCompanionGolden;
exports.isQuarantineLedger = isQuarantineLedger;
exports.isLintBaseline = isLintBaseline;
exports.isFreezeLedger = isFreezeLedger;
exports.parseFreezeDiff = parseFreezeDiff;
exports.isFreezeLowerOrRemoveDiff = isFreezeLowerOrRemoveDiff;
exports.isFreezeSplitRelocationDiff = isFreezeSplitRelocationDiff;
exports.freezeWithinParents = freezeWithinParents;
exports.freezeWithinBound = freezeWithinBound;
exports.emittedFreezeKeysFor = emittedFreezeKeysFor;
exports.freezeLedgerRaises = freezeLedgerRaises;
exports.committedFileExists = committedFileExists;
exports.isSafeRepoRelative = isSafeRepoRelative;
exports.planPathFor = planPathFor;
exports.parseSplitTrailer = parseSplitTrailer;
exports.isSplitManifest = isSplitManifest;
exports.stagedBytes = stagedBytes;
exports.parentBytes = parentBytes;
exports.inheritedFromParent = inheritedFromParent;
exports.stagedRawChanges = stagedRawChanges;
exports.isProvedMetadataRelocation = isProvedMetadataRelocation;
exports.isStagedDeletion = isStagedDeletion;
exports.detectSplitCommit = detectSplitCommit;
exports.testFamilyRelocations = testFamilyRelocations;
exports.inheritedBrowserFamily = inheritedBrowserFamily;
exports.browserMetadataSelection = browserMetadataSelection;
exports.detectSplitBatch = detectSplitBatch;
exports.browserCohortPeers = browserCohortPeers;
exports.splitVerifyResult = splitVerifyResult;
exports.releaseFence = releaseFence;
exports.checkCommitMessage = checkCommitMessage;
exports.isGoldenFile = isGoldenFile;
exports.isRatchetFile = isRatchetFile;
exports.isSensitive = isSensitive;
exports.isDeflakeEvidence = isDeflakeEvidence;
exports.classifyFiles = classifyFiles;
exports.isSourcePins = isSourcePins;
exports.owningProjectDir = owningProjectDir;
exports.declaredDynamicRequireFiles = declaredDynamicRequireFiles;
exports.rafBaselineRemovedRows = rafBaselineRemovedRows;
exports.ratchetCompanionScope = ratchetCompanionScope;
exports.isCompanionRatchet = isCompanionRatchet;
exports.checkIsolatedCommit = checkIsolatedCommit;
