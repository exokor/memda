// @a4-section release-filesystem/part-03 -- moved verbatim from ../release-filesystem.js (V lines 2432-3507) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
let MAX_COMPONENT_LENGTH, OWNED_GROUP_LAYOUT_FIELDS, OWNERSHIP_ISSUE_CODE, RETAINING_CLEANUP_PHASES,
  RETAINING_OPERATION_PHASES, assertMissingBelowReachableAncestor, assertReleaseId, attachFilesystemCleanup,
  canonicalInstallRoot, containedIn, createDescriptorLedger, createPhaseRecorder, crypto, filesystemCleanup,
  fixedEnumValue, fs, heldDirectoryMatches, immutableOutcome, inspectReleaseOwnership, isSafeComponent,
  issueCodeOf, metadataTarget, normalizeIssueCode, ownershipRefusal, path, prepareOwnedNewLeaf,
  readCheckedRegularFile, readEntry, readOwnCleanupData, readOwnDataProperty, releaseFilesystemRefusal,
  safeErrorCode;
srv.$mirrors({
  MAX_COMPONENT_LENGTH: (v) => { MAX_COMPONENT_LENGTH = v; },
  OWNED_GROUP_LAYOUT_FIELDS: (v) => { OWNED_GROUP_LAYOUT_FIELDS = v; },
  OWNERSHIP_ISSUE_CODE: (v) => { OWNERSHIP_ISSUE_CODE = v; },
  RETAINING_CLEANUP_PHASES: (v) => { RETAINING_CLEANUP_PHASES = v; },
  RETAINING_OPERATION_PHASES: (v) => { RETAINING_OPERATION_PHASES = v; },
  assertMissingBelowReachableAncestor: (v) => { assertMissingBelowReachableAncestor = v; },
  assertReleaseId: (v) => { assertReleaseId = v; },
  attachFilesystemCleanup: (v) => { attachFilesystemCleanup = v; },
  canonicalInstallRoot: (v) => { canonicalInstallRoot = v; }, containedIn: (v) => { containedIn = v; },
  createDescriptorLedger: (v) => { createDescriptorLedger = v; },
  createPhaseRecorder: (v) => { createPhaseRecorder = v; }, crypto: (v) => { crypto = v; },
  filesystemCleanup: (v) => { filesystemCleanup = v; }, fixedEnumValue: (v) => { fixedEnumValue = v; },
  fs: (v) => { fs = v; }, heldDirectoryMatches: (v) => { heldDirectoryMatches = v; },
  immutableOutcome: (v) => { immutableOutcome = v; },
  inspectReleaseOwnership: (v) => { inspectReleaseOwnership = v; },
  isSafeComponent: (v) => { isSafeComponent = v; }, issueCodeOf: (v) => { issueCodeOf = v; },
  metadataTarget: (v) => { metadataTarget = v; }, normalizeIssueCode: (v) => { normalizeIssueCode = v; },
  ownershipRefusal: (v) => { ownershipRefusal = v; }, path: (v) => { path = v; },
  prepareOwnedNewLeaf: (v) => { prepareOwnedNewLeaf = v; },
  readCheckedRegularFile: (v) => { readCheckedRegularFile = v; }, readEntry: (v) => { readEntry = v; },
  readOwnCleanupData: (v) => { readOwnCleanupData = v; },
  readOwnDataProperty: (v) => { readOwnDataProperty = v; },
  releaseFilesystemRefusal: (v) => { releaseFilesystemRefusal = v; },
  safeErrorCode: (v) => { safeErrorCode = v; },
});
// @a4-prelude-end

/**
 * The ONE immutable FILE publisher.
 *
 * Exported as a builtins-only factory (`{fsOps = fs, randomBytes = crypto.randomBytes}`) so a test
 * can inject a deterministic local filesystem seam and a fixed scratch name, and so the DEFAULT
 * owner can be created at module load with NO filesystem effect of its own. The publisher takes
 * `{installRoot, kind, id, contents}` where `kind` is one of the two FIXED immutable kinds
 * (`receipt`, `stale-lease`) -- never an arbitrary output path, and `id` is validated by the ONE
 * identifier/layout owner above.
 *
 * Protocol (in order, all state local to the call):
 *   1. validate DATA first, then admit an already-existing physical root and real receipts parent;
 *   2. retain root/parent directory descriptors and their checked exact BigInt dev/ino/type;
 *   3. allocate an unpredictable `wx` 0600 sibling scratch and write the EXACT prepared UTF-8 bytes
 *      with a complete short-write loop (no guessed universal size cap), then `fsync` it;
 *   4. open + fstat-compare a read guard while the writer is still held; close the writer exactly
 *      once, marking it attempted BEFORE the syscall -- a writer-close failure prevents publication;
 *   5. recheck the held root/parent/scratch identities, then `linkSync(scratch, final)` as the SOLE
 *      immutable visibility operation. There is never a rename fallback, an overwrite, or an unlink
 *      of the final as compensation;
 *   6. a thrown link reconciles the final `lstat` against the retained own inode: equal => published;
 *      distinct inode with EEXIST => not-published by this operation; anything else => unknown.
 *      Equal BYTES never establish authority;
 *   7. once published, `fsync` the parent to request link persistence, remove only this call's
 *      captured scratch (checked by its own inode, but ONLY while the held root/parent identities
 *      still match) and `fsync` the parent again. The scratch is retained when the link sync failed,
 *      and `sync` is `acknowledged` only when THAT link fsync succeeded;
 *   8. close every numeric descriptor exactly once from a local per-call ledger.
 *
 * Publication truth is never reverted by a later sync/cleanup/close error, and an acknowledged sync
 * stays acknowledged across one. A known pre-link/admission failure is `not-published`, never
 * `unknown`: `unknown` is reserved for an ATTEMPTED link whose visibility cannot be reconciled. The
 * bounded guarantee is limited: these are ordinary Node path rechecks with the stated same-user
 * check/use limit -- no hostile same-UID race freedom, no multi-document atomicity, no
 * network-filesystem qualification and no hardware power-loss claim.
 */
function createImmutableMetadataPublisher({ fsOps = fs, randomBytes = crypto.randomBytes } = {}) {
  if (!fsOps || typeof fsOps.openSync !== 'function') throw releaseFilesystemRefusal('invalid metadata publisher');
  if (typeof randomBytes !== 'function') throw releaseFilesystemRefusal('invalid metadata publisher');

  function publish({ installRoot, kind, id, contents } = {}) {
    const issues = [];
    const seenPhases = new Set();
    const record = (phase, code) => {
      if (seenPhases.has(phase)) return;
      seenPhases.add(phase);
      issues.push({ phase, code: normalizeIssueCode(code) });
    };
    // The ONE private descriptor ledger owns every descriptor this
    // publication opens. The phases are preserved EXACTLY as before the extraction -- a writer
    // close stays `writer-close`, a guard/root/parent close stays `descriptor-close` -- because the
    // ledger records through the caller's own bounded recorder instead of collapsing every failure
    // into one label.
    const descriptors = createDescriptorLedger(fsOps, (phase, code) => record(phase, code));
    const closeAll = () => descriptors.closeAll();
    const cleanupFrom = (requested) =>
      (RETAINING_CLEANUP_PHASES.some((phase) => seenPhases.has(phase)) ? 'retained' : requested);
    const finish = ({ path: target = null, publication = 'unknown', sync = 'uncertain', cleanup = 'retained' }) => {
      closeAll();
      return immutableOutcome({ path: target, publication, sync, cleanup: cleanupFrom(cleanup), issues });
    };
    // A KNOWN non-visibility outcome: this call either refused before the sole visibility operation
    // or observed that the final is a foreign inode. `publication:'unknown'` is reserved for a link
    // that was ATTEMPTED and whose visibility cannot be reconciled. No link persistence was
    // requested, so `sync` is conservatively `uncertain` and never claims an acknowledged
    // publication sync. `cleanup` is only forced to `retained` by a retaining phase having fired.
    const notPublished = ({ phase = 'admission', code = OWNERSHIP_ISSUE_CODE, path: target = null, cleanup = 'complete' } = {}) => {
      record(phase, code);
      return finish({ path: target, publication: 'not-published', sync: 'uncertain', cleanup });
    };

    // ── admission (I): fixed kind and the EXACT prepared DATA snapshot, BEFORE any filesystem
    //    effect. A caller-supplied Buffer is copied ONCE here; nothing later re-reads it. ──
    if (kind !== 'receipt' && kind !== 'stale-lease') {
      return notPublished();
    }
    let payload = null;
    try {
      // The ONE payload snapshot is itself fallible, so it happens BEFORE any owned resource and a
      // failure becomes a KNOWN bounded nonpublication instead of escaping with its own text.
      //
      // A Buffer is BYTES, never a value: `Buffer.copyBytesFrom` is the INTRINSIC view copy -- it
      // reads the view's underlying bytes and never consults a caller `valueOf`/`toJSON`/getter, so a
      // Buffer whose `valueOf` returns DIFFERENT bytes can no longer substitute forged content for the
      // argument this call was handed, and a throwing `valueOf` is simply never invoked. (Root's
      // brokered probe on the pinned runtime: `Buffer.from(buffer)` published the forged bytes,
      // `Buffer.copyBytesFrom(buffer)` matched the original bytes; a Proxy-wrapped real Buffer still
      // answers `Buffer.isBuffer === true` but makes the intrinsic copy refuse.) UTF-8 strings keep
      // their exact `Buffer.from(string, 'utf8')` encoding, and there is no guessed size cap.
      if (typeof contents === 'string') payload = Buffer.from(contents, 'utf8');
      else if (Buffer.isBuffer(contents)) payload = Buffer.copyBytesFrom(contents);
    } catch (error) {
      return notPublished({ phase: 'admission', code: issueCodeOf(error) });
    }
    if (payload === null) return notPublished();
    let physicalRoot;
    let ownership;
    try {
      physicalRoot = canonicalInstallRoot(installRoot);
      ownership = inspectReleaseOwnership(physicalRoot);
    } catch (error) {
      return notPublished({ code: issueCodeOf(error) });
    }
    if (!ownership.rootExists) return notPublished();
    let target;
    try {
      target = metadataTarget(ownership, kind, id);
    } catch (error) {
      return notPublished({ code: issueCodeOf(error) });
    }
    // A known occupied final (any type, including a dangling link) is never replaced, overwritten
    // or unlinked: this operation reports not-published and leaves the occupant byte-for-byte.
    let occupied;
    try {
      occupied = fsOps.lstatSync(target);
    } catch (error) {
      if (safeErrorCode(error) !== 'ENOENT') return notPublished({ code: issueCodeOf(error), path: target });
      occupied = null;
    }
    if (occupied !== null) return finish({ path: target, publication: 'not-published', sync: 'uncertain', cleanup: 'complete' });

    // ── admission (II): the unpredictable scratch NAME is materialized BEFORE any descriptor is
    //    acquired, so a throwing/absent RNG leaves zero owned resources and still returns a bounded
    //    outcome instead of leaking guards. There is no guessed byte cap anywhere in this path. ──
    let scratch;
    try {
      const material = randomBytes(10);
      if (!Buffer.isBuffer(material) || material.length === 0) {
        const error = new Error('unusable random material');
        error.code = 'EIO';
        throw error;
      }
      scratch = path.join(path.dirname(target), `.${path.basename(target)}.${material.toString('hex')}.tmp`);
    } catch (error) {
      return notPublished({ code: issueCodeOf(error), path: target });
    }

    const parent = path.dirname(target);
    const openHeld = (dir, label) => {
      const fd = fsOps.openSync(dir, 'r');
      const entry = descriptors.track(fd, label);
      const stat = fsOps.fstatSync(fd, { bigint: true });
      if (!stat.isDirectory()) throw ownershipRefusal();
      return { fd, dev: stat.dev, ino: stat.ino, entry };
    };
    let rootHold;
    let parentHold;
    try {
      rootHold = openHeld(physicalRoot, 'root');
      parentHold = openHeld(parent, 'parent');
      if (!heldDirectoryMatches(fsOps, physicalRoot, rootHold) || !heldDirectoryMatches(fsOps, parent, parentHold)) {
        throw ownershipRefusal();
      }
    } catch (error) {
      return notPublished({ code: issueCodeOf(error), path: target });
    }

    // ── create: unpredictable exclusive 0600 sibling scratch ──
    let writer;
    try {
      writer = descriptors.track(fsOps.openSync(scratch, 'wx', 0o600), 'writer');
    } catch (error) {
      return notPublished({ phase: 'create', code: issueCodeOf(error), path: target });
    }
    // The scratch's OWN identity is captured from the writer descriptor while it is still held, so a
    // later path substitution is detected rather than deleted.
    let scratchIdentity = null;
    try {
      const stat = fsOps.fstatSync(writer.fd, { bigint: true });
      scratchIdentity = { dev: stat.dev, ino: stat.ino };
    } catch (error) {
      // An UNIDENTIFIED own scratch: the writer fd exists but this call cannot prove which inode it
      // created, so nothing may be removed. The create failure AND the retained temp-cleanup
      // OBLIGATION are both observed as fixed bounded phases, with NO deletion attempt, and the
      // acquired descriptors are still settled exactly once by `finish`.
      record('create', issueCodeOf(error));
      record('temp-cleanup', OWNERSHIP_ISSUE_CODE);
      return finish({ path: target, publication: 'not-published', sync: 'uncertain', cleanup: 'retained' });
    }
    const removeOwnScratch = () => {
      if (scratchIdentity === null) {
        record('temp-cleanup', OWNERSHIP_ISSUE_CODE);
        return false;
      }
      // A captured scratch inode alone does NOT authorize a cleanup: the held physical ROOT and
      // PARENT must still be this call's admitted directories. A substituted/aliased parent is
      // refused rather than unlinked through, even when the scratch inode still matches.
      if (!heldDirectoryMatches(fsOps, physicalRoot, rootHold) || !heldDirectoryMatches(fsOps, parent, parentHold)) {
        record('temp-cleanup', OWNERSHIP_ISSUE_CODE);
        return false;
      }
      let current;
      try {
        current = fsOps.lstatSync(scratch, { bigint: true });
      } catch (error) {
        // A PROVEN absence is the only lstat error that authorizes "nothing to remove"; any other
        // failure is an unknown identity and retains the scratch rather than unlinking blindly.
        if (safeErrorCode(error) === 'ENOENT') return true;
        record('temp-cleanup', issueCodeOf(error));
        return false;
      }
      if (current.dev !== scratchIdentity.dev || current.ino !== scratchIdentity.ino) {
        record('temp-cleanup', OWNERSHIP_ISSUE_CODE);
        return false;
      }
      try {
        fsOps.unlinkSync(scratch);
        return true;
      } catch (error) {
        record('temp-cleanup', issueCodeOf(error));
        return false;
      }
    };
    const finishNotPublished = () => {
      const removed = removeOwnScratch();
      return finish({ path: target, publication: 'not-published', sync: 'uncertain', cleanup: removed ? 'complete' : 'retained' });
    };
    const closeOnce = (entry, phase) => {
      // Mark attempted BEFORE the syscall: a close is never retried, because a retry could close a
      // descriptor number the runtime already reused.
      return descriptors.close(entry, phase);
    };

    // ── write: complete short-write loop over the EXACT bytes snapshotted before any effect ──
    try {
      let offset = 0;
      while (offset < payload.length) {
        const written = fsOps.writeSync(writer.fd, payload, offset, payload.length - offset);
        if (!Number.isSafeInteger(written) || written <= 0) {
          const error = new Error('incomplete immutable write');
          error.code = 'EIO';
          throw error;
        }
        offset += written;
      }
    } catch (error) {
      record('write', issueCodeOf(error));
      return finishNotPublished();
    }

    // ── file-sync: the scratch bytes are durable before any visibility is attempted ──
    try {
      fsOps.fsyncSync(writer.fd);
    } catch (error) {
      record('file-sync', issueCodeOf(error));
      return finishNotPublished();
    }

    // ── guard: open and fstat-compare a read guard while the writer is STILL held ──
    let guard;
    try {
      guard = descriptors.track(fsOps.openSync(scratch, 'r'), 'guard');
      const stat = fsOps.fstatSync(guard.fd, { bigint: true });
      if (!stat.isFile() || stat.dev !== scratchIdentity.dev || stat.ino !== scratchIdentity.ino) {
        throw ownershipRefusal();
      }
    } catch (error) {
      record('guard', issueCodeOf(error));
      return finishNotPublished();
    }

    // ── writer-close: exactly once, attempted-marked; a failure prevents publication AND retains
    //    cleanup, because an ambiguous close is an unresolved resource, not a removed name. ──
    if (!closeOnce(writer, 'writer-close')) {
      return finishNotPublished();
    }

    // ── reconcile: recheck the held root/parent/scratch identities immediately before the link ──
    try {
      if (!heldDirectoryMatches(fsOps, physicalRoot, rootHold) || !heldDirectoryMatches(fsOps, parent, parentHold)) {
        throw ownershipRefusal();
      }
      const stat = fsOps.lstatSync(scratch, { bigint: true });
      if (stat.dev !== scratchIdentity.dev || stat.ino !== scratchIdentity.ino) throw ownershipRefusal();
    } catch (error) {
      record('reconcile', issueCodeOf(error));
      return finishNotPublished();
    }

    // ── link: the SOLE immutable visibility operation ──
    try {
      fsOps.linkSync(scratch, target);
    } catch (error) {
      let observed = null;
      let reconcileError = null;
      try {
        observed = fsOps.lstatSync(target, { bigint: true });
      } catch (failure) {
        reconcileError = failure;
      }
      if (reconcileError === null && observed
          && observed.dev === scratchIdentity.dev && observed.ino === scratchIdentity.ino) {
        // The link DID become visible before the error surfaced: the final IS this call's inode.
        // A reconciled publication continues to the sync/cleanup steps below.
      } else if (reconcileError === null && safeErrorCode(error) === 'EEXIST') {
        // A distinct inode occupies the final: this operation did not publish it, and the occupant
        // is never touched. Equal bytes would not have established authority either.
        record('link', 'EEXIST');
        return finishNotPublished();
      } else {
        if (reconcileError !== null) record('reconcile', issueCodeOf(reconcileError));
        record('link', issueCodeOf(error));
        return finish({ path: target, publication: 'unknown', sync: 'uncertain', cleanup: 'retained' });
      }
    }

    // ── published: request LINK persistence, then remove ONLY this call's captured scratch ──
    // `sync:'acknowledged'` means exactly "the requested parent fsync for the visibility link
    // succeeded". A failed FIRST parent fsync is `sync:'uncertain'` with the scratch RETAINED and
    // the final untouched -- the file fsync only ever acknowledged scratch CONTENT, never the later
    // link, so it can never be reported as acknowledged publication sync.
    let linkSynced = true;
    try {
      fsOps.fsyncSync(parentHold.fd);
    } catch (error) {
      record('link-sync', issueCodeOf(error));
      linkSynced = false;
    }
    let cleanup = 'retained';
    if (linkSynced) {
      const removed = removeOwnScratch();
      if (removed) {
        try {
          fsOps.fsyncSync(parentHold.fd);
          cleanup = 'complete';
        } catch (error) {
          record('cleanup-sync', issueCodeOf(error));
          cleanup = 'retained';
        }
      }
    }
    // `published` is the retained truth: no later sync/cleanup/close error reverts it, and an
    // ALREADY acknowledged link sync stays acknowledged across a later cleanup-sync or
    // descriptor-close failure.
    return finish({ path: target, publication: 'published', sync: linkSynced ? 'acknowledged' : 'uncertain', cleanup });
  }

  return publish;
}

/** The process-wide DEFAULT owner. Creating it at module load has no filesystem effect: it only
 *  closes over the real `fs`/`crypto.randomBytes`. */
let defaultImmutableMetadataPublisher; srv.$step(() => { (defaultImmutableMetadataPublisher = createImmutableMetadataPublisher()); }, 'const');

/** The default immutable publication entry point. */
function publishImmutableMetadataFile(options) {
  return defaultImmutableMetadataPublisher(options);
}

/** Admission policy for a metadata destination at publication time. A receipt is immutable, so any
 *  occupied leaf refuses; the mutable failure flag may replace an admitted real regular file. */
function assertMetadataTargetAdmissible(kind, target) {
  const stat = readEntry(target);
  if (!stat) {
    assertMissingBelowReachableAncestor(target);
    return;
  }
  if (kind !== 'failure' && kind !== 'in-progress') throw releaseFilesystemRefusal('invalid metadata path');
  if (stat.isSymbolicLink() || !stat.isFile()) throw releaseFilesystemRefusal('invalid metadata path');
}

/**
 * The ONE private guarded MUTABLE leaf replacement, shared by the two public mutable writers
 * (`writeGuardedMetadataFile` for the `failure` flag and `writeGuardedRuntimePackageFile` for a
 * payload's own fixed `package.json`).
 *
 * It performs exactly ONE checked rename of an ALREADY-PREPARED own scratch onto `target`, and it is
 * the only place either writer re-checks its ORIGINAL authority. Callers own their own admission
 * (`assertOriginalTarget`), their own prepared leaf and their own refusal vocabulary (`refuse`,
 * `leafRefusal`); this helper owns only the rename/reconcile/once-settle sequencing, so neither writer
 * clones a second descriptor, rename or scratch-cleanup manager.
 *
 * Guarantees: the prepared leaf's ORIGINAL root/parent/scratch/final authority is re-checked
 * immediately before the ONE rename; a performed rename is never undone ("compensated") and a failed
 * rename's own scratch is removed only while its captured inode and a held real parent still match; the
 * reported namespace `effect` is what ACTUALLY happened (`none`/`created`/`replaced`/`unknown`); every
 * descriptor the leaf acquired is settled exactly once; and a performed rename with an uncertain
 * descriptor close is refused as `retained` with the ACTUAL `replaced` effect rather than reported
 * clean or rolled back.
 */
function replaceOwnedMutableLeaf({ leaf, fsOps, target, local, refuse, assertOriginalTarget, leafRefusal }) {
  let renamed = false;
  let effect = 'created';
  try {
    // Root/parent/scratch/final admission immediately before the ONE rename, on the ORIGINAL
    // retained authority. The caller supplies its own fixed refusal vocabulary.
    assertOriginalTarget();
    if (!leaf.assertOriginal()) throw leafRefusal();
    try {
      fsOps.renameSync(leaf.path, target);
      renamed = true;
      effect = 'replaced';
    } catch (error) {
      // Reconcile the reported failure against the CAPTURED own leaf inode: a performed rename is
      // never undone ("compensated"), an own scratch still in place means the rename did not happen,
      // and anything else is unreconciled -- never a remembered-pathname deletion.
      const performed = leaf.ownInodeAt(target);
      const scratchPresent = leaf.ownInodeAt(leaf.path);
      if (performed) {
        renamed = true;
        effect = 'replaced';
      } else if (scratchPresent) {
        effect = 'created';
      } else {
        local.record('reconcile', OWNERSHIP_ISSUE_CODE);
        effect = 'unknown';
      }
      local.record('rename', issueCodeOf(error));
      throw error;
    }
  } catch (error) {
    let settledEffect = effect;
    if (!renamed && settledEffect !== 'unknown') {
      // The own scratch is removed only while the ORIGINAL root/parent and a live own descriptor
      // still match, and the reported namespace effect is the ACTUAL result of that attempt: a
      // successfully removed scratch is `none`, a retained created leaf is `created`, and an
      // ambiguous namespace is `unknown`. The removal result is never discarded.
      if (leaf.removeOwnLeaf()) settledEffect = 'none';
      else settledEffect = leaf.ownInodeAt(leaf.path) ? 'created' : 'unknown';
    }
    const settled = leaf.settle();
    throw refuse(error, settled.state === 'complete' ? 'complete' : 'retained', settledEffect);
  }
  // A PERFORMED rename stays performed: there is deliberately no fallible post-rename work and no
  // unlink of the final as compensation for a later observation.
  const settled = leaf.settle();
  if (settled.state !== 'complete') throw refuse(null, 'retained', 'replaced');
  return target;
}

/** Guarded publication of the ONE mutable metadata leaf. This writer is narrowed to the
 *  mutable `failure` flag ONLY: immutable publication is the hard-link publisher, and there is
 *  deliberately no alternate weak rename path for an immutable destination.
 *
 *  The same-parent unpredictable EXCLUSIVE 0600 temp is now created by the
 *  ONE private owned-new-leaf routine, and the rename is a CHECKED rename -- the temp is removed
 *  after a failed rename only while the created inode and a held real parent still match. There is
 *  deliberately NO final compensation and NO fallible post-rename work: a performed rename stays
 *  performed even if a later observation is uncertain. Every failure carries the prepared finite
 *  `releaseOperation` diagnostic; no descriptor is ever closed twice.
 */
function writeGuardedMetadataFile({ installRoot, kind, id, contents } = {}, { fsOps = fs, randomBytes = crypto.randomBytes } = {}) {
  if (kind !== 'failure' && kind !== 'in-progress') throw releaseFilesystemRefusal('invalid metadata path');
  if (!fsOps || typeof fsOps.openSync !== 'function') throw releaseFilesystemRefusal('invalid metadata path');
  if (typeof randomBytes !== 'function') throw releaseFilesystemRefusal('invalid metadata path');
  const ownership = inspectReleaseOwnership(installRoot);
  const canonicalRoot = ownership.layout.installRoot;
  const target = metadataTarget(ownership, kind, id);
  const parent = path.dirname(target);
  const parentStat = readEntry(parent);
  if (!parentStat || parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw releaseFilesystemRefusal('invalid metadata path');
  }
  assertMetadataTargetAdmissible(kind, target);
  const payload = typeof contents === 'string' ? contents : String(contents ?? '');
  const local = createPhaseRecorder();
  const retainedIssue = () => local.issues.some((issue) => RETAINING_OPERATION_PHASES.includes(issue.phase));
  const refuse = (primary, state, effect) =>
    attachFilesystemCleanup(
      primary,
      filesystemCleanup({ state: retainedIssue() ? 'retained' : state, effect, issues: local.issues }),
      'RELEASE_FILESYSTEM_INVALID',
      'invalid metadata path',
    );
  let tempName;
  try {
    const material = randomBytes(10);
    if (!Buffer.isBuffer(material) || material.length === 0) {
      const error = new Error('unusable random material');
      error.code = 'EIO';
      throw error;
    }
    tempName = `.${path.basename(target)}.${material.toString('hex')}.tmp`;
  } catch (error) {
    local.record('create', issueCodeOf(error));
    throw refuse(error, 'complete', 'none');
  }
  // The leaf's ORIGINAL install root/parent chain and its live own read guard stay held
  // through the revalidation and the ONE guarded rename below. There is deliberately no
  // close-then-reopen-adopt of whichever parent occupies the pathname later.
  let leaf;
  try {
    leaf = prepareOwnedNewLeaf(
      { installRoot: canonicalRoot, dir: parent, name: tempName, payload },
      { fsOps, record: local.record },
    );
  } catch (error) {
    // Carry the INNER prepared leaf's ACTUAL trusted cleanup diagnostic through this fixed
    // outer refusal instead of flattening it into a blanket unknown/unknown. Only own-DATA composition
    // is used (no getter/iterator/nested unvalidated object), the inner's real state/effect win, and
    // this call's own bounded issues are merged rather than dropped -- so a scrub that removed the
    // scratch and closed every descriptor still reports `complete`/`none`.
    const inner = readOwnCleanupData(readOwnDataProperty(error, 'filesystemCleanup'));
    throw attachFilesystemCleanup(
      error,
      filesystemCleanup({
        state: inner?.state ?? (retainedIssue() ? 'retained' : 'unknown'),
        effect: inner?.effect ?? 'unknown',
        issues: [...local.issues, ...(inner?.issues ?? [])],
      }),
      'RELEASE_FILESYSTEM_INVALID',
      'invalid metadata path',
    );
  }
  if (!leaf.created) {
    // A collided PRE-EXISTING temp is never adopted, replaced or cleaned by this call: the
    // unpredictable name makes this practically unreachable, and the conservative answer is a
    // refusal with zero cleanup.
    local.record('create', OWNERSHIP_ISSUE_CODE);
    leaf.settle();
    throw refuse(null, 'retained', 'none');
  }
  return replaceOwnedMutableLeaf({
    leaf,
    fsOps,
    target,
    local,
    refuse,
    leafRefusal: () => releaseFilesystemRefusal('invalid metadata path'),
    assertOriginalTarget: () => {
      const rechecked = inspectReleaseOwnership(canonicalRoot);
      if (metadataTarget(rechecked, kind, id) !== target) throw releaseFilesystemRefusal('invalid metadata path');
      assertMetadataTargetAdmissible(kind, target);
      const parentAgain = readEntry(parent);
      if (!parentAgain || parentAgain.isSymbolicLink() || !parentAgain.isDirectory()) {
        throw releaseFilesystemRefusal('invalid metadata path');
      }
    },
  });
}

// ── The ONE fixed-root runtime MANIFEST replacement ──────────────────────────────────────────
// A supported public CONTAINER (a flat payload with no installer slot, no `current`/`previous`
// pointer and no installer-managed control directory) still needs its own runtime provenance
// recorded for the NEXT realm's admission, and it must be recorded in the payload's existing
// `package.json`. That leaf is deliberately NOT a metadata `kind`: it is not a receipt, a failure
// flag, a stale-lease archive or a backup, so it gets no `METADATA_KINDS` entry, no new
// directory-operation role and no second writer manager. It is the SAME guarded
// temp+rename+reconcile+once-settle algorithm above, reached through `replaceOwnedMutableLeaf`, on
// ONE FIXED leaf name under ONE canonical caller root.
const RUNTIME_PACKAGE_LEAF = 'package.json';
// The ONE admitted manifest bound, applied to the CURRENT lstat and the HELD fstat by the admitted
// reader BEFORE a single byte is read, and to the serialized replacement payload BEFORE any write.
const RUNTIME_PACKAGE_MAX_BYTES = 1048576;
// The caller's EXPECTED admitted-file tuple is exactly five fields -- the admitted reader's identity
// and digest fields with its `bytes` payload omitted: canonical decimal TEXT for the two identities,
// a lowercase-hex content digest, and the admitted size/mode as non-negative safe integers. The tuple
// is CLOSED: an extra key (including `bytes`), a missing key, a non-canonical number or a non-string
// identity is refused as inadmissible DATA rather than narrowed into a partial comparison.
const RUNTIME_PACKAGE_METADATA_KEYS = Object.freeze(['dev', 'ino', 'mode', 'sha256', 'size']);
const RUNTIME_PACKAGE_DECIMAL = /^(?:0|[1-9][0-9]*)$/u;
const RUNTIME_PACKAGE_SHA256 = /^[a-f0-9]{64}$/u;
// The closed-JSON walk is bounded in DEPTH and NODE COUNT, so a hostile payload shape can neither
// run caller JS nor make this admission walk unbounded.
const RUNTIME_PACKAGE_MAX_DEPTH = 32;
const RUNTIME_PACKAGE_MAX_NODES = 100000;

/** Admit the caller's EXPECTED original-file tuple as closed DATA: exactly the five admitted-reader
 *  fields, read through own DATA descriptors only, with no accessor, no inherited value and no
 *  coercion. It NARROWS this call's admission (a changed original refuses) and is deliberately never
 *  cleanup authority: nothing here may authorize removing or replacing anything. */
function admittedRuntimePackageMetadata(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  let descriptors;
  try {
    descriptors = Object.getOwnPropertyDescriptors(value);
  } catch {
    return null;
  }
  const keys = Object.keys(descriptors).sort();
  if (keys.length !== RUNTIME_PACKAGE_METADATA_KEYS.length) return null;
  for (const [index, key] of [...RUNTIME_PACKAGE_METADATA_KEYS].sort().entries()) {
    if (keys[index] !== key) return null;
  }
  const fields = {};
  for (const key of RUNTIME_PACKAGE_METADATA_KEYS) {
    const descriptor = descriptors[key];
    if (typeof descriptor.get === 'function' || typeof descriptor.set === 'function') return null;
    fields[key] = descriptor.value;
  }
  for (const key of ['dev', 'ino']) {
    if (typeof fields[key] !== 'string' || !RUNTIME_PACKAGE_DECIMAL.test(fields[key])) return null;
  }
  if (typeof fields.sha256 !== 'string' || !RUNTIME_PACKAGE_SHA256.test(fields.sha256)) return null;
  if (!Number.isSafeInteger(fields.size) || fields.size < 0 || fields.size > RUNTIME_PACKAGE_MAX_BYTES) {
    return null;
  }
  if (!Number.isSafeInteger(fields.mode) || fields.mode < 0 || fields.mode > 0o777) return null;
  return Object.freeze({ ...fields });
}

/** Walk one candidate value as CLOSED JSON: plain objects (`Object.prototype`/`null`) and real
 *  arrays only, own ENUMERABLE DATA properties only, no symbol key, no `toJSON` hook, no accessor, no
 *  function/bigint/undefined, no cycle, `Number.isFinite` numbers only, bounded depth and node count.
 *  Nothing in here invokes caller code -- `Object.getOwnPropertyDescriptors` snapshots values instead
 *  of running getters -- so an admitted payload can never execute as part of admission. */
function isClosedJsonPayload(value) {
  const seen = new Set();
  let nodes = 0;
  const walk = (candidate, depth) => {
    if (depth > RUNTIME_PACKAGE_MAX_DEPTH) return false;
    nodes += 1;
    if (nodes > RUNTIME_PACKAGE_MAX_NODES) return false;
    if (candidate === null || typeof candidate === 'string' || typeof candidate === 'boolean') return true;
    if (typeof candidate === 'number') return Number.isFinite(candidate);
    if (typeof candidate !== 'object') return false;
    if (seen.has(candidate)) return false;
    seen.add(candidate);
    if (Array.isArray(candidate)) {
      if (Object.getPrototypeOf(candidate) !== Array.prototype) return false;
    } else if (Object.getPrototypeOf(candidate) !== Object.prototype && Object.getPrototypeOf(candidate) !== null) {
      return false;
    }
    if (Object.getOwnPropertySymbols(candidate).length > 0) return false;
    if (Object.prototype.hasOwnProperty.call(candidate, 'toJSON')) return false;
    const descriptors = Object.getOwnPropertyDescriptors(candidate);
    for (const key of Object.keys(descriptors)) {
      const descriptor = descriptors[key];
      if (typeof descriptor.get === 'function' || typeof descriptor.set === 'function') return false;
      if (descriptor.enumerable !== true) continue;
      if (!walk(descriptor.value, depth + 1)) return false;
    }
    return true;
  };
  return walk(value, 0);
}

/** Serialize the ONE admissible payload: a CLOSED JSON OBJECT (never an array, never a primitive),
 *  canonicalized exactly the way the existing manifest writers serialize a manifest, and bounded
 *  BEFORE any write. Returns `null` for anything inadmissible -- one fixed refusal, zero effects. */
function serializeRuntimePackagePayload(contents) {
  if (contents === null || typeof contents !== 'object' || Array.isArray(contents)) return null;
  let admissible = false;
  try {
    admissible = isClosedJsonPayload(contents);
  } catch {
    admissible = false;
  }
  if (!admissible) return null;
  let text;
  try {
    text = JSON.stringify(contents, null, 2);
  } catch {
    return null;
  }
  if (typeof text !== 'string' || text.length === 0) return null;
  const bytes = Buffer.from(`${text}\n`, 'utf8');
  if (bytes.length > RUNTIME_PACKAGE_MAX_BYTES) return null;
  return bytes;
}

/**
 * Guarded replacement of the ONE FIXED-Root runtime manifest, `<canonical codeRoot>/package.json`.
 *
 * The destination is a FIXED leaf name under a canonical caller root: there is deliberately no caller
 * filename, no metadata `kind`, no path map and no second writable destination, so this writer cannot
 * be generalized into an arbitrary-path rewriter. The leaf must ALREADY EXIST as a real regular
 * non-link file (an absent, linked, directory or special leaf refuses with zero effects), and the
 * caller's `expectedMetadata` -- its OWN previously admitted tuple for that same leaf -- must still
 * describe it exactly. That tuple is DATA: it narrows this call's admission and never becomes cleanup
 * authority.
 *
 * Reuses the admitted primitives only: ONE `canonicalInstallRoot` resolution, ONE
 * `holdOwnedDirectory` hold on the ORIGINAL canonical root (re-checked before the exclusive scratch is
 * created and again immediately before the ONE rename), the admitted bounded `readCheckedRegularFile`
 * (1 MiB, applied to the current lstat and the held fstat BEFORE any read), the shared private
 * `prepareOwnedNewLeaf` scratch manager and the shared `replaceOwnedMutableLeaf` rename/reconcile/
 * once-settle sequencing. Nothing here creates a second descriptor, rename or scratch-cleanup manager,
 * and nothing here weakens the existing mutable `failure` writer.
 *
 * Returns the canonical target path ONLY on a clean, complete settlement -- exactly like the mutable
 * `failure` writer -- and otherwise throws one fixed typed refusal carrying the bounded
 * `filesystemCleanup` DATA (state/effect/issues) for what this call actually achieved.
 */
function writeGuardedRuntimePackageFile({ codeRoot, contents, expectedMetadata } = {}, { fsOps = fs, randomBytes = crypto.randomBytes } = {}) {
  if (!fsOps || typeof fsOps.openSync !== 'function') throw releaseFilesystemRefusal('invalid runtime package replacement');
  if (typeof randomBytes !== 'function') throw releaseFilesystemRefusal('invalid runtime package replacement');
  const local = createPhaseRecorder();
  const retainedIssue = () => local.issues.some((issue) => RETAINING_OPERATION_PHASES.includes(issue.phase));
  const refuse = (primary, state, effect) =>
    attachFilesystemCleanup(
      primary,
      filesystemCleanup({ state: retainedIssue() ? 'retained' : state, effect, issues: local.issues }),
      'RELEASE_FILESYSTEM_INVALID',
      'invalid runtime package replacement',
    );

  // ── the caller's DATA-only expectation and the closed payload: both BEFORE any hold or read ──────
  const expected = admittedRuntimePackageMetadata(expectedMetadata);
  if (expected === null) {
    throw refuse(releaseFilesystemRefusal('runtime package replacement has no admitted original file tuple'), 'complete', 'none');
  }
  const payload = serializeRuntimePackagePayload(contents);
  if (payload === null) {
    throw refuse(releaseFilesystemRefusal('runtime package replacement payload is not a bounded closed JSON object'), 'complete', 'none');
  }

  let canonicalRoot;
  try {
    canonicalRoot = canonicalInstallRoot(codeRoot);
  } catch (error) {
    local.record('admission', issueCodeOf(error));
    throw refuse(error, 'complete', 'none');
  }
  const target = path.join(canonicalRoot, RUNTIME_PACKAGE_LEAF);

  // ── the ONE original directory hold ─────────────────────────────────────────────────────────────
  let rootHold = null;
  try {
    rootHold = holdOwnedDirectory(fsOps, canonicalRoot, { label: 'runtime-package-root', record: local.record });
  } catch (error) {
    local.record('hold', issueCodeOf(error));
    throw refuse(error, 'retained', 'none');
  }
  let rootSettled = false;
  /** Settle the ONE root hold exactly once and report the ACTUAL descriptor truth. A close fault (or a
   *  hold that reported its own bounded issues) is retained uncertainty, never a clean result. */
  const settleRoot = () => {
    if (rootSettled) return 'complete';
    rootSettled = true;
    let outcome = null;
    try {
      outcome = rootHold.close();
    } catch (error) {
      local.record('descriptor-close', issueCodeOf(error));
    }
    if (outcome === null || outcome.state !== 'complete') {
      local.record('descriptor-close', OWNERSHIP_ISSUE_CODE);
    }
    for (const issue of Array.isArray(outcome?.issues) ? outcome.issues : []) local.record(issue.phase, issue.code);
    return outcome !== null && outcome.state === 'complete' ? 'complete' : 'retained';
  };

  // ── the admitted ORIGINAL leaf tuple ────────────────────────────────────────────────────────────
  let admitted = null;
  try {
    admitted = readCheckedRegularFile(fsOps, target, { maxBytes: RUNTIME_PACKAGE_MAX_BYTES, record: local.record });
  } catch (error) {
    settleRoot();
    throw refuse(error, 'complete', 'none');
  }
  // The tuple this call OBSERVED must equal the tuple the CALLER admitted: an observed replacement is
  // never adopted, and the two reads are never mixed into one record.
  if (admitted.sha256 !== expected.sha256 || admitted.size !== expected.size || admitted.mode !== expected.mode
      || admitted.dev !== expected.dev || admitted.ino !== expected.ino) {
    local.record('admission', OWNERSHIP_ISSUE_CODE);
    settleRoot();
    throw refuse(releaseFilesystemRefusal('runtime package manifest is not the admitted original file'), 'complete', 'none');
  }
  /** The ORIGINAL root hold and the admitted leaf IDENTITY re-check: `dev`/`ino`/`size`/`mode` are
   *  re-observed on the CURRENT non-link leaf, so a byte-identical replacement (a different inode) or
   *  an appended/rewritten leaf refuses and is left exactly as the foreign writer left it. This is an
   *  observation, never cleanup authority. */
  const originalStillHeld = () => {
    if (!rootHold.matches()) return false;
    let current;
    try {
      current = fsOps.lstatSync(target, { bigint: true });
    } catch {
      return false;
    }
    return !current.isSymbolicLink() && current.isFile()
      && String(current.dev) === expected.dev && String(current.ino) === expected.ino
      && Number(current.size) === expected.size && Number(current.mode & 0o777n) === expected.mode;
  };
  if (!originalStillHeld()) {
    local.record('hold', OWNERSHIP_ISSUE_CODE);
    settleRoot();
    throw refuse(releaseFilesystemRefusal('runtime package manifest changed before the replacement scratch'), 'retained', 'none');
  }

  // ── the same-parent unpredictable EXCLUSIVE 0600 scratch ────────────────────────────────────────
  let tempName;
  try {
    const material = randomBytes(10);
    if (!Buffer.isBuffer(material) || material.length === 0) {
      const error = new Error('unusable random material');
      error.code = 'EIO';
      throw error;
    }
    tempName = `.${RUNTIME_PACKAGE_LEAF}.${material.toString('hex')}.tmp`;
  } catch (error) {
    local.record('create', issueCodeOf(error));
    settleRoot();
    throw refuse(error, 'complete', 'none');
  }
  let leaf;
  try {
    leaf = prepareOwnedNewLeaf({
      installRoot: canonicalRoot,
      dir: canonicalRoot,
      name: tempName,
      payload,
      // The authority this call ALREADY holds is bound before any effect of the leaf.
      assertAuthority: () => {
        if (!originalStillHeld()) {
          throw releaseFilesystemRefusal('runtime package manifest changed before the replacement scratch');
        }
      },
    }, { fsOps, record: local.record });
  } catch (error) {
    const inner = readOwnCleanupData(readOwnDataProperty(error, 'filesystemCleanup'));
    const rootState = settleRoot();
    throw attachFilesystemCleanup(
      error,
      filesystemCleanup({
        state: rootState === 'complete' && inner?.state === 'complete' && !retainedIssue() ? 'complete' : 'retained',
        effect: inner?.effect ?? 'unknown',
        issues: [...local.issues, ...(inner?.issues ?? [])],
      }),
      'RELEASE_FILESYSTEM_INVALID',
      'invalid runtime package replacement',
    );
  }
  if (!leaf.created) {
    // A collided PRE-EXISTING scratch is never adopted, replaced or cleaned by this call: the
    // unpredictable name makes this practically unreachable, and the conservative answer is a refusal
    // with zero cleanup.
    local.record('create', OWNERSHIP_ISSUE_CODE);
    leaf.settle();
    settleRoot();
    throw refuse(null, 'retained', 'none');
  }
  try {
    const published = replaceOwnedMutableLeaf({
      leaf,
      fsOps,
      target,
      local,
      refuse,
      leafRefusal: () => releaseFilesystemRefusal('invalid runtime package replacement'),
      assertOriginalTarget: () => {
        if (!originalStillHeld()) {
          throw releaseFilesystemRefusal('runtime package manifest changed before the replacement rename');
        }
      },
    });
    // A PERFORMED rename stays performed; a close fault on the ORIGINAL root hold is reported as
    // retained uncertainty with the ACTUAL `replaced` effect rather than reverting the publication.
    if (settleRoot() !== 'complete') throw refuse(null, 'retained', 'replaced');
    return published;
  } catch (error) {
    const rootState = settleRoot();
    const inner = readOwnCleanupData(readOwnDataProperty(error, 'filesystemCleanup'));
    // The root hold's own close fault is part of THIS call's bounded truth, so a refusal raised before
    // that close is re-carried with the merged issues rather than reporting a descriptor settlement it
    // never observed.
    if (inner !== null && rootState === 'complete') throw error;
    throw attachFilesystemCleanup(error, filesystemCleanup({
      state: inner?.state === 'complete' && rootState === 'complete' ? 'complete' : 'retained',
      effect: inner?.effect ?? 'unknown',
      issues: [...local.issues, ...(inner?.issues ?? [])],
    }), 'RELEASE_FILESYSTEM_INVALID', 'invalid runtime package replacement');
  }
}

/** Read-only resolution of one child of an inspected owned group (`release`/`staging`/`backup`).
 *  `name` must be a single safe component: no separator, no NUL and no dot component. Generated
 *  stage/update-prefixed names may legitimately exceed the 128-character SLOT id limit while staying
 *  within the filesystem's own filename limit, so this uses the component bound, not the id bound. */
function ownedDirectoryChild({ installRoot, group, name, requireAbsent = false, requireExisting = false } = {}) {
  const field = fixedEnumValue(OWNED_GROUP_LAYOUT_FIELDS, group);
  if (field === undefined) throw releaseFilesystemRefusal('invalid owned directory');
  if (!isSafeComponent(name, MAX_COMPONENT_LENGTH)) throw releaseFilesystemRefusal('invalid owned directory');
  const ownership = inspectReleaseOwnership(installRoot);
  if (!ownership.rootExists) throw releaseFilesystemRefusal('invalid owned directory');
  const groupDir = ownership.layout[field];
  const groupStat = readEntry(groupDir);
  if (groupStat && (groupStat.isSymbolicLink() || !groupStat.isDirectory())) {
    throw releaseFilesystemRefusal('invalid owned directory');
  }
  const child = path.join(groupDir, name);
  const stat = groupStat ? readEntry(child) : null;
  if (!stat) {
    if (requireExisting) throw releaseFilesystemRefusal('invalid owned directory');
    return Object.freeze({ path: child, exists: false });
  }
  // requireAbsent treats ANY occupied leaf as a conflict, including a dangling link.
  if (requireAbsent) throw releaseFilesystemRefusal('invalid owned directory');
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw releaseFilesystemRefusal('invalid owned directory');
  let real;
  try {
    real = fs.realpathSync(child);
  } catch {
    throw releaseFilesystemRefusal('invalid owned directory');
  }
  if (!containedIn(groupDir, real)) throw releaseFilesystemRefusal('invalid owned directory');
  return Object.freeze({ path: child, exists: true });
}

/**
 * The ONE narrow production directory HOLD.
 *
 * It exists because the source-copy plan genuinely needs an exact-identity hold on an explicit
 * physical directory (opened BEFORE the inventory walk and re-checked after the copy) without
 * reaching into the module-private descriptor ledger. It is deliberately NOT a general descriptor or
 * path framework: one directory, its BigInt identity, a `matches()` re-check and a close-once
 * `close()` that reports bounded truth.
 */
function holdOwnedDirectory(fsOps, dir, { label = 'hold', record = null } = {}) {
  if (!fsOps || typeof fsOps.openSync !== 'function') throw releaseFilesystemRefusal('invalid owned hold');
  const local = createPhaseRecorder();
  const note = (phase, code) => {
    local.record(phase, code);
    if (typeof record === 'function') record(phase, code);
  };
  const ledger = createDescriptorLedger(fsOps, note);
  const refuse = (primary) => attachFilesystemCleanup(
    primary,
    filesystemCleanup({ state: 'retained', effect: 'none', issues: local.issues }),
    'RELEASE_FILESYSTEM_INVALID',
    'invalid owned hold',
  );
  let fd = null;
  let stat = null;
  try {
    fd = fsOps.openSync(dir, 'r');
    stat = fsOps.fstatSync(ledger.track(fd, label).fd, { bigint: true });
  } catch (error) {
    note('hold', safeErrorCode(error));
    ledger.closeAll();
    throw refuse(error);
  }
  if (!stat.isDirectory()) {
    note('hold', OWNERSHIP_ISSUE_CODE);
    ledger.closeAll();
    throw refuse(null);
  }
  let closed = false;
  let settleState = null;
  return Object.freeze({
    dir,
    dev: stat.dev,
    ino: stat.ino,
    identity: Object.freeze({ dev: String(stat.dev), ino: String(stat.ino) }),
    matches() {
      return !closed && heldDirectoryMatches(fsOps, dir, { fd, dev: stat.dev, ino: stat.ino });
    },
    close() {
      if (closed) return settleState;
      closed = true;
      const allClosed = ledger.closeAll();
      if (!allClosed) note('descriptor-close', OWNERSHIP_ISSUE_CODE);
      settleState = Object.freeze({
        state: allClosed ? 'complete' : 'retained',
        issues: Object.freeze(local.issues.map((issue) => Object.freeze({ phase: issue.phase, code: issue.code }))),
      });
      return settleState;
    },
  });
}

/**
 * The ONE finite backup READ guard owner.
 *
 * It derives ONLY the fixed `update-<transaction-id>` root/group/update-ID paths (never an arbitrary
 * caller path), opens and fstats each one, requires a REAL directory, and compares the exact BigInt
 * identity the caller expected -- or, for the READ-ONLY verifier, captures the currently admitted
 * structural identities as read-only guards. A guard failure to ACQUIRE is a refusal: the caller must
 * never run its body with fewer required holds. `close()` is attempted once, per-descriptor
 * independent and sticky, and returns the bounded `{state, issues}` truth instead of swallowing it.
 */
function createBackupReadGuard({ installRoot, transactionId, expectedBinding = null } = {}, { fsOps = fs } = {}) {
  if (!fsOps || typeof fsOps.openSync !== 'function') throw releaseFilesystemRefusal('invalid backup read guard');
  const transactionKey = assertReleaseId(transactionId, 'transaction');
  if (expectedBinding !== null) {
    if (typeof expectedBinding !== 'object' || Array.isArray(expectedBinding)) {
      throw releaseFilesystemRefusal('invalid backup read guard');
    }
    for (const key of ['rootIdentity', 'groupIdentity', 'childIdentity']) {
      const value = expectedBinding[key];
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw releaseFilesystemRefusal('invalid backup read guard');
      }
      if (typeof value.dev !== 'string' || !/^[0-9]+$/u.test(value.dev)
          || typeof value.ino !== 'string' || !/^[0-9]+$/u.test(value.ino)) {
        throw releaseFilesystemRefusal('invalid backup read guard');
      }
    }
  }
  const local = createPhaseRecorder();
  const record = (phase, code) => local.record(phase, code);
  const ledger = createDescriptorLedger(fsOps, record);
  let retained = false;
  const holds = [];
  const refuse = (primary, state, effect) => attachFilesystemCleanup(
    primary,
    filesystemCleanup({ state, effect, issues: local.issues }),
    'RELEASE_FILESYSTEM_INVALID',
    'invalid backup read guard',
  );
  const settle = () => {
    const allClosed = ledger.closeAll();
    if (!allClosed) {
      retained = true;
      record('descriptor-close', OWNERSHIP_ISSUE_CODE);
    }
    return Object.freeze({
      state: retained ? 'retained' : 'complete',
      issues: Object.freeze(local.issues.map((issue) => Object.freeze({ phase: issue.phase, code: issue.code }))),
    });
  };
  let physicalRoot = null;
  let layout = null;
  try {
    physicalRoot = canonicalInstallRoot(installRoot);
    layout = inspectReleaseOwnership(physicalRoot).layout;
  } catch (error) {
    record('hold', issueCodeOf(error));
    retained = true;
    settle();
    throw refuse(error, 'retained', 'none');
  }
  const backupRoot = path.join(layout.backupDir, `update-${transactionKey}`);
  const targets = [
    ['root', physicalRoot, expectedBinding === null ? null : expectedBinding.rootIdentity],
    ['group', layout.backupDir, expectedBinding === null ? null : expectedBinding.groupIdentity],
    ['child', backupRoot, expectedBinding === null ? null : expectedBinding.childIdentity],
  ];
  for (const [label, dir, identity] of targets) {
    let fd = null;
    try {
      fd = fsOps.openSync(dir, 'r');
    } catch (error) {
      record('hold', safeErrorCode(error));
      retained = true;
      settle();
      throw refuse(error, 'retained', 'none');
    }
    const entry = ledger.track(fd, `guard-${label}`);
    let stat;
    try {
      stat = fsOps.fstatSync(fd, { bigint: true });
    } catch (error) {
      record('hold', safeErrorCode(error));
      retained = true;
      ledger.close(entry, 'descriptor-close');
      settle();
      throw refuse(error, 'retained', 'none');
    }
    if (!stat.isDirectory()
        || (identity !== null && (String(stat.dev) !== identity.dev || String(stat.ino) !== identity.ino))) {
      record('hold', OWNERSHIP_ISSUE_CODE);
      retained = true;
      ledger.close(entry, 'descriptor-close');
      settle();
      throw refuse(null, 'retained', 'none');
    }
    holds.push({ fd, label, dir, dev: stat.dev, ino: stat.ino, entry });
  }
  return Object.freeze({
    assert() {
      for (const hold of holds) {
        if (!heldDirectoryMatches(fsOps, hold.dir, hold)) {
          record('reconcile', OWNERSHIP_ISSUE_CODE);
          retained = true;
          throw attachFilesystemCleanup(
            null,
            filesystemCleanup({ state: 'retained', effect: 'unknown', issues: local.issues }),
            'RELEASE_FILESYSTEM_INVALID',
            'invalid backup read guard',
          );
        }
      }
    },
    close() {
      return settle();
    },
    identities() {
      return Object.freeze(holds.map((hold) => Object.freeze({
        label: hold.label, dir: hold.dir, dev: String(hold.dev), ino: String(hold.ino),
      })));
    },
  });
}
// @a4-epilogue-begin
srv.$provide({
  get createImmutableMetadataPublisher() { return createImmutableMetadataPublisher; },
  get publishImmutableMetadataFile() { return publishImmutableMetadataFile; },
  get assertMetadataTargetAdmissible() { return assertMetadataTargetAdmissible; },
  get writeGuardedMetadataFile() { return writeGuardedMetadataFile; },
  get writeGuardedRuntimePackageFile() { return writeGuardedRuntimePackageFile; },
  get ownedDirectoryChild() { return ownedDirectoryChild; },
  get holdOwnedDirectory() { return holdOwnedDirectory; },
  get createBackupReadGuard() { return createBackupReadGuard; },
}, 'ffffffff');
}; // @a4-epilogue-end
