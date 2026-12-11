'use strict';
const S = require('../state');
const pfsOps = require('./01-fs-ops');
const perrno = require('./02-errno');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');



// ---------------------------------------------------------------------------
// Reserved mutex / sidecar admission (section C). BEFORE any JS FD open/read/
// close on a selected config/discovery/snapshot input or target, the caller
// resolves the physical target and refuses when its path OR exact dev/ino
// selects the held mutex database (or an observed sidecar identity, including
// hardlink aliases). Directory FDs and metadata-only lstat checks are allowed;
// an independent JS FD on the mutex inode is not.
// ---------------------------------------------------------------------------

function _observeSidecarIdentities(ops, context) {
  const observed = [];
  for (const sidecarPath of context.reservedSidecarPaths || []) {
    let stat;
    try {
      stat = ops.lstatSync(sidecarPath, { bigint: true });
    } catch (error) {
      // Unknown/unreadable is NOT absence: a failed observation must fail
      // closed instead of silently un-reserving an object we may hold.
      if (perrno._errno(error) !== 'ENOENT') throw perrno._lockUnavailable(perrno.STEP.sidecar);
      continue; // a sidecar that genuinely does not exist has no identity to reserve
    }
    observed.push(perrno._identityOf(stat));
  }
  return observed;
}

// `mutexIdentity` arrives from the lock DATA context as exact DECIMAL STRINGS
// (see _decimalIdentity). Parsing them back as Number would round two distinct
// inodes above 2^53 into one value, so the round-trip stays BigInt end to end.
function _parseDecimalIdentity(value) {
  if (typeof value !== 'string' || !/^(?:0|[1-9][0-9]*)$/.test(value)) return null;
  return BigInt(value);
}

function _contextIdentity(context) {
  const identity = context && context.mutexIdentity;
  if (!identity) return null;
  const dev = _parseDecimalIdentity(identity.dev);
  const ino = _parseDecimalIdentity(identity.ino);
  if (dev === null || ino === null) return null;
  return { dev, ino };
}

// Refuse when a candidate resolves to a reserved object. Throws
// CLIENT_CONFIG_CONFLICT; never silently skips the target.
//
// The check is on the canonical REFERENT plus its exact dev/ino: lstat of the
// LOGICAL leaf alone misses a symlink whose target is a hardlink alias of the
// held mutex (non-reserved pathname, unrelated symlink inode), which would let
// an independent JS FD reach the mutex inode.
function assertNotReserved(candidatePath, context, fsOps) {
  if (!context) return null;
  const ops = fsOps || fs;
  const mutexPath = context.mutexPath;
  const reservedPaths = new Set([mutexPath, ...(context.reservedSidecarPaths || [])]);
  const mutexIdentity = _contextIdentity(context);
  // A context without a usable exact identity cannot admit anything: refusing
  // is the only honest answer.
  if (!mutexIdentity) throw perrno._lockUnavailable(perrno.STEP.sidecar);
  const reservedIdentities = [mutexIdentity, ..._observeSidecarIdentities(ops, context)];
  const logical = path.resolve(candidatePath);
  // Canonicalize the candidate through its longest EXISTING prefix, so a
  // `/var`-vs-`/private/var` alias of a reserved pathname refuses exactly like
  // the literal spelling even when the object does not exist yet, and a missing
  // tail is never left unresolved.
  const canonical = perrno._canonicalizePath(ops, candidatePath);
  let stat = null;
  try {
    stat = ops.lstatSync(canonical, { bigint: true });
  } catch (error) {
    if (perrno._errno(error) !== 'ENOENT') throw perrno._fail('CLIENT_CONFIG_CONFLICT');
    stat = null; // admitted absence: the path checks below are the whole guard
  }
  if (reservedPaths.has(logical) || reservedPaths.has(canonical)) throw perrno._fail('CLIENT_CONFIG_CONFLICT');
  if (stat) {
    const identity = perrno._identityOf(stat);
    if (reservedIdentities.some((candidate) => perrno._sameIdentity(candidate, identity))) throw perrno._fail('CLIENT_CONFIG_CONFLICT');
  }
  return canonical;
}

// ---------------------------------------------------------------------------
// Narrow config capture / physical-target replacement (section D).
//
// `captureClientConfigFile` returns a LOCAL held-file object (not a wire-data
// capability and not a lock/reentrancy permission):
//   source.text                 exact validated UTF8 text, or null for ADMITTED absence
//   source.revalidate()         identity/alias/parent/bytes/mode/owner recheck
//   source.replace(preparedText) one physical-target replacement; equal bytes = no-op
//   source.close()              close each held FD once
// Every real caller does capture/parse/plan/revalidate/snapshot/write/close
// inside its ONE SQLite hold; the object itself never takes a lock.
// ---------------------------------------------------------------------------

// `expectedSize` arrives as a BigInt (bigint stat) or a safe-integer Number; it
// is validated as an exact integer and used as a Number, which is exact for any
// representable file size. The relation is stated deliberately — never a
// BigInt/Number strict comparison, which would be vacuously true.
function _readAll(ops, fd, expectedSize) {
  const limit = Number(perrno._exactInteger(expectedSize));
  const chunks = [];
  const buffer = Buffer.allocUnsafe(65536);
  let position = 0;
  for (;;) {
    const read = ops.readSync(fd, buffer, 0, buffer.length, position);
    if (read === 0) break;
    chunks.push(Buffer.from(buffer.subarray(0, read)));
    position += read;
    if (position > limit) break; // growth bookend: the caller re-stats after
  }
  return Buffer.concat(chunks);
}

function _decodeFatalUtf8(buffer) {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
  } catch {
    throw perrno._fail('CLIENT_CONFIG_PARSE_REFUSED', 'encoding'); // unsupported encoding refuses before any write
  }
}

function _writeAll(ops, fd, text) {
  const buffer = Buffer.from(text, 'utf8');
  let offset = 0;
  while (offset < buffer.length) {
    const written = ops.writeSync(fd, buffer, offset, buffer.length - offset);
    if (!(written > 0)) throw perrno._fail('CLIENT_CONFIG_PARTIAL_APPLY');
    offset += written;
  }
  return buffer.length;
}

// The ONE platform seam this lock already threads (createClientConfigLock -> the callback
// context), never an inline process.platform. A caller that hands a capture a `mutexContext` inherits
// the lock's platform, so no caller site needed a second argument; the explicit option is the seam a
// unit test injects directly.
function _capturePlatform(options, context) {
  if (typeof options.platform === 'string' && options.platform) return options.platform;
  if (context && typeof context.platform === 'string' && context.platform) return context.platform;
  return process.platform;
}

function captureClientConfigFile(logicalPath, options = {}) {
  const ops = pfsOps._fsOps(options.fsOps);
  const context = options.mutexContext || null;
  const allowMissing = options.allowMissing === true;
  const newFileMode = Number.isInteger(options.newFileMode) ? options.newFileMode : 0o600;
  const platform = _capturePlatform(options, context);
  if (typeof logicalPath !== 'string' || !logicalPath || !path.isAbsolute(logicalPath)) {
    throw perrno._fail('CLIENT_CONFIG_CONTEXT_UNSUPPORTED');
  }

  // Reserved admission happens BEFORE any source FD open.
  assertNotReserved(logicalPath, context, ops);

  const logicalParent = path.dirname(logicalPath);
  // A missing PARENT TAIL is a deferred absence, not a refusal: an actually
  // planned new output may need a fixed owned parent, and the components are
  // created one at a time in replace() AFTER every pre-effect check. A
  // missing/unreadable/foreign component never becomes "absence".
  const parentInfo = perrno._resolveWithDeferredTail(ops, logicalParent);
  const parentDir = parentInfo.existing;
  const parentStat = ops.lstatSync(parentDir, { bigint: true });
  if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) throw perrno._fail('CLIENT_CONFIG_CONFLICT');
  const parentIdentity = perrno._identityOf(parentStat);
  if (parentInfo.missing.length && !allowMissing) throw perrno._fail('CLIENT_CONFIG_CONFLICT');

  const state = {
    logicalPath,
    logicalParent,
    parentDir,
    // The ORIGINAL admitted parent directory object is held for the whole
    // source lifetime, so a later replacement of the directory name can never
    // be mistaken for the directory we admitted.
    parentFd: null,
    parentIdentity,
    deferredParentComponents: parentInfo.missing.slice(),
    createdParentFds: [],
    // The CANONICAL physical target: canonical admitted parent + exact leaf.
    // Binding the raw logical spelling here made revalidate() compare
    // `/private/var/...` against `/var/...` and lose ownership on every
    // ordinary regular-file write.
    targetPath: path.join(parentDir, ...parentInfo.missing, path.basename(logicalPath)),
    presence: 'absent',
    text: null,
    sourceFd: null,
    sourceIdentity: null,
    sourceStat: null,
    logicalLinkText: null,
    logicalStat: null,
    bytes: null,
    closed: false,
    closeResult: null,
    // Bounded close observations made DURING this capture's lifetime
    // (a retired source FD, a scratch writer, a scratch read guard). They are
    // merged into the sticky close() result, so a handle that failed to close
    // mid-operation can never be reported clean later — even when the handle
    // that replaced it closed perfectly.
    lifetimeIssues: [],
  };

  // ONE local issue list for this capture's OWN cleanup observations, shared by
  // the nested unwind and the outer unwind (a handle is nulled before its
  // close, so the second pass can never attempt it twice).
  const issues = [];
  try {
    assertNotReserved(parentDir, context, ops);
    state.parentFd = ops.openSync(parentDir, 'r');
    const heldParent = ops.fstatSync(state.parentFd, { bigint: true });
    if (!perrno._sameIdentity(perrno._identityOf(heldParent), parentIdentity)) throw perrno._fail('CLIENT_CONFIG_CONFLICT');

    let leafStat = null;
    try {
      leafStat = ops.lstatSync(logicalPath, { bigint: true });
    } catch (error) {
      if (perrno._errno(error) !== 'ENOENT') throw perrno._fail('CLIENT_CONFIG_CONFLICT');
    }
    if (!leafStat && !allowMissing) throw perrno._fail('CLIENT_CONFIG_CONFLICT');

    if (leafStat) {
      if (leafStat.isDirectory()) throw perrno._fail('CLIENT_CONFIG_CONFLICT');
      if (leafStat.isSymbolicLink()) {
        // A healthy leaf alias may resolve to a current-UID regular one-link
        // target; a dangling/looping/nonregular target refuses. The alias
        // itself is never written and never chmod'd.
        let physical;
        try {
          physical = ops.realpathSync(logicalPath);
        } catch {
          throw perrno._fail('CLIENT_CONFIG_CONFLICT');
        }
        assertNotReserved(physical, context, ops);
        const physicalStat = ops.lstatSync(physical, { bigint: true });
        if (!physicalStat.isFile() || physicalStat.isSymbolicLink() || perrno._nlinkOf(physicalStat) !== 1n) {
          throw perrno._fail('CLIENT_CONFIG_CONFLICT');
        }
        let linkText = null;
        try {
          linkText = ops.readlinkSync(logicalPath);
        } catch {
          linkText = null;
        }
        state.targetPath = physical;
        state.logicalLinkText = linkText;
        state.logicalStat = { identity: perrno._identityOf(leafStat), raw: leafStat };
        if (!perrno._sameIdentity(perrno._identityOf(physicalStat), perrno._identityOf(ops.statSync(logicalPath, { bigint: true })))) {
          throw perrno._fail('CLIENT_CONFIG_CONFLICT'); // retargeted between lstat and stat
        }
        state.sourceStat = physicalStat;
      } else {
        if (!leafStat.isFile()) throw perrno._fail('CLIENT_CONFIG_CONFLICT');
        state.sourceStat = leafStat;
        state.logicalStat = { identity: perrno._identityOf(leafStat), raw: leafStat };
      }

      assertNotReserved(state.targetPath, context, ops);
      state.presence = 'file';
      state.sourceIdentity = perrno._identityOf(state.sourceStat);
      state.sourceFd = ops.openSync(state.targetPath, 'r');
      try {
        const opened = ops.fstatSync(state.sourceFd, { bigint: true });
        if (!perrno._sameIdentity(perrno._identityOf(opened), state.sourceIdentity)) {
          throw perrno._ownershipLost('capture_inode_swap'); // replaced between lstat and open
        }
        const before = perrno._identityOf(opened);
        state.bytes = _readAll(ops, state.sourceFd, opened.size);
        const after = ops.fstatSync(state.sourceFd, { bigint: true });
        if (!perrno._sameIdentity(perrno._identityOf(after), before)
          || perrno._sizeOf(after) !== perrno._sizeOf(opened)
          || BigInt(state.bytes.length) !== perrno._sizeOf(opened)) {
          throw perrno._ownershipLost('capture_torn_read'); // short read / growth bookend
        }
        state.text = _decodeFatalUtf8(state.bytes);
      } catch (error) {
        // Open→fstat/read/fatal-UTF8 failure unwinds IMMEDIATELY, closing the
        // source FD exactly once, and surfaces the safe owned code (or the
        // fixed fallback for a raw value) carrying these cleanup observations.
        perrno._unwindSourceHandles(ops, state, issues);
        throw perrno._newError(
          'CLIENT_CONFIG_OWNERSHIP_LOST',
          issues,
          S.isClientConfigError(error) ? error : null,
          perrno._ownershipAttribution('capture_read_failed', error),
        );
      }
    }
  } catch (error) {
    perrno._unwindSourceHandles(ops, state, issues);
    throw perrno._newError('CLIENT_CONFIG_CONFLICT', issues, S.isClientConfigError(error) ? error : null);
  }

  return _clientConfigSource(ops, state, { context, newFileMode, platform });
}

function _clientConfigSource(ops, state, { context, newFileMode, platform = process.platform }) {
  function revalidate() {
    if (state.closed) throw perrno._ownershipLost('revalidate_presence');
    // The ORIGINAL admitted parent must still be bound to its canonical path:
    // held object identity AND the current namespace resolution.
    perrno._assertParentBinding(ops, state);
    // Logical leaf/alias binding must still resolve to the same physical target.
    let resolvedLogical = state.logicalPath;
    try {
      resolvedLogical = ops.realpathSync(state.logicalPath);
    } catch (error) {
      if (state.presence === 'absent' && perrno._errno(error) === 'ENOENT') return true;
      throw perrno._ownershipLost('revalidate_presence');
    }
    if (state.presence === 'file' && resolvedLogical !== state.targetPath) throw perrno._ownershipLost('revalidate_presence');
    if (state.presence === 'absent') throw perrno._ownershipLost('revalidate_presence'); // uncertain missingness: refuse
    if (state.presence === 'file') {
      const stat = ops.lstatSync(state.targetPath, { bigint: true });
      if (!stat.isFile() || stat.isSymbolicLink() || perrno._nlinkOf(stat) !== 1n) throw perrno._ownershipLost('revalidate_identity');
      if (!perrno._sameIdentity(perrno._identityOf(stat), state.sourceIdentity)) throw perrno._ownershipLost('revalidate_identity');
      if (perrno._modeBits(stat) !== perrno._modeBits(state.sourceStat)) throw perrno._ownershipLost('revalidate_identity');
      if (perrno._uidOf(stat) !== perrno._uidOf(state.sourceStat)) throw perrno._ownershipLost('revalidate_identity');
      // Observed same-inode byte change refuses: the source text we planned
      // against is no longer what is on disk.
      const guardFd = ops.openSync(state.targetPath, 'r');
      try {
        const opened = ops.fstatSync(guardFd, { bigint: true });
        if (!perrno._sameIdentity(perrno._identityOf(opened), state.sourceIdentity)) throw perrno._ownershipLost('revalidate_bytes');
        const bytes = _readAll(ops, guardFd, opened.size);
        if (!bytes.equals(state.bytes)) throw perrno._ownershipLost('revalidate_bytes');
      } finally {
        ops.closeSync(guardFd); // a read-only guard on the CONFIG inode is allowed (not the mutex DB)
      }
    }
    if (state.logicalStat && state.logicalStat.identity) {
      const leaf = ops.lstatSync(state.logicalPath, { bigint: true });
      if (state.logicalStat.raw.isSymbolicLink()) {
        if (!leaf.isSymbolicLink()) throw perrno._ownershipLost('revalidate_symlink');
        if (!perrno._sameIdentity(perrno._identityOf(leaf), state.logicalStat.identity)) throw perrno._ownershipLost('revalidate_symlink');
      }
    }
    return true;
  }

  function _intendedMode() {
    if (state.presence === 'file') return perrno._modeBits(state.sourceStat); // exact existing mode preserved
    return newFileMode;
  }

  // ONE close discipline for every handle this capture opens during its
  // lifetime. The caller clears its own binding BEFORE calling this (so a
  // throwing close is never retried on the same numeric FD), and a failed close
  // is retained as this capture's bounded `directory-close` observation — the
  // uncertainty is never dropped, and never reported as a clean close. Returns
  // the raw failure to its caller only so it can decide whether that failure is
  // the operation's primary; nothing raw ever leaves this module.
  function _closeRetaining(fd) {
    try {
      ops.closeSync(fd);
      return null;
    } catch (error) {
      perrno._pushIssue(state.lifetimeIssues, 'directory-close', error);
      return error;
    }
  }

  // The win32 fix: release this capture's OWN handle on the physical target
  // immediately before the physical replacement, and mark it released so close() never double-closes
  // the numeric FD.
  //
  // WHY: libuv's renameSync is MoveFileExW(REPLACE_EXISTING) on win32, and that call fails with a
  // sharing violation (`EPERM: operation not permitted, rename ...`) while ANY handle on the TARGET is
  // open — even one libuv itself opened with FILE_SHARE_DELETE. Measured on the native install
  // `open-read-handle-on-target: RENAME-THREW code=EPERM` versus `no-open-handle:
  // RENAME-OK`. The capture's read-only source descriptor is exactly such a handle: it is opened at
  // capture time and, until now, held for the whole source lifetime.
  //
  // WHERE: this runs at the LAST possible point — after revalidate(), the parent/scratch identity
  // rechecks above, and the scratch writer/read-guard settlement — so every identity and unchanged
  // check the code makes has already run, and the only two handles this capture opens on the target
  // (this source FD, and revalidate()'s transient guard) are dealt with before the rename. The other
  // descriptors this capture holds are DIRECTORY handles (the admitted parent and any created parent
  // tail), which never block a rename of one of the directory's entries.
  //
  // POSIX is byte-for-byte unchanged: rename over an open file is defined there, so the handle stays
  // open across the rename exactly as before.
  function _releaseTargetHandleForRename() {
    if (platform !== 'win32') return;
    if (state.sourceFd === null || state.sourceFd === undefined) return;
    const releasedFd = state.sourceFd;
    state.sourceFd = null; // marked released BEFORE the syscall; never retried, never double-closed
    if (_closeRetaining(releasedFd)) throw perrno._fail('CLIENT_CONFIG_UPDATE_FAILED');
  }

  // The PRODUCTION-visible preparation step for this source's own
  // deferred parent tail. It revalidates the source (so an earlier effect
  // cannot have invalidated the plan) and then creates + holds exactly the
  // components that were absent at capture time — nothing else. The channel is
  // the source object itself: no manager, no registry, no global bypass, and
  // no other source can adopt these directories as its own.
  function prepareParents() {
    if (state.closed) throw perrno._ownershipLost('parent_deferred');
    revalidate();
    const created = perrno._prepareDeferredParents(ops, state);
    return Object.freeze({ created });
  }

  function replace(preparedText) {
    if (typeof preparedText !== 'string') throw perrno._fail('CLIENT_CONFIG_CONTEXT_UNSUPPORTED');
    if (state.closed) throw perrno._ownershipLost('replace_scratch');
    if (state.presence === 'file' && preparedText === state.text) {
      return { written: false, applied: true }; // equal prepared bytes: no-op, inode/mtime preserved
    }
    revalidate();
    // Creation happens HERE — after the all-source/pre-effect checks — and only
    // for the exact owned parent tail this plan needs.
    perrno._prepareDeferredParents(ops, state);
    const intendedMode = _intendedMode();
    const scratchDir = path.dirname(state.targetPath);
    const parentBefore = perrno._identityOf(ops.lstatSync(scratchDir, { bigint: true }));
    const scratchPath = path.join(
      scratchDir,
      `.${path.basename(state.targetPath)}.memda-${process.pid}-${crypto.randomBytes(8).toString('hex')}`,
    );
    let scratchFd = null;
    let scratchIdentity = null;
    try {
      // Reserved-object admission precedes EVERY JS FD open, including our own
      // freshly-named scratch leaf (a deterministic seam can substitute it).
      assertNotReserved(scratchPath, context, ops);
      scratchFd = ops.openSync(scratchPath, 'wx', intendedMode);
      const created = ops.fstatSync(scratchFd, { bigint: true });
      scratchIdentity = perrno._identityOf(created);
      _writeAll(ops, scratchFd, preparedText);
      ops.fsyncSync(scratchFd);
      ops.fchmodSync(scratchFd, intendedMode); // explicit intended mode, immune to umask
      // The scratch WRITER is settled here. The binding is cleared
      // BEFORE the syscall — the old code cleared it AFTER, so a throwing close
      // re-entered the catch below and retried the same numeric FD — and the
      // failure is retained as this capture's bounded `directory-close`
      // observation. Nothing has been published yet, so the fixed code is the
      // update-failed one: the scratch bytes are not proven durable.
      const scratchWriterFd = scratchFd;
      scratchFd = null;
      if (_closeRetaining(scratchWriterFd)) throw perrno._fail('CLIENT_CONFIG_UPDATE_FAILED');
      // Retained read guard: the scratch we are about to rename must still hold
      // exactly the prepared bytes.
      assertNotReserved(scratchPath, context, ops); // fresh admission: never adopt a substituted scratch
      const guardFd = ops.openSync(scratchPath, 'r');
      // A failure in the guard's own BODY is the operation's
      // primary and is thrown only after the guard is settled, so the guard's
      // close can never MASK it (the old `finally { closeSync }` replaced the
      // body's exception with its own). The guard's close failure is retained
      // as a bounded observation in every case, and is itself the primary only
      // when the body completed.
      let guardPrimary = null;
      try {
        const bytes = _readAll(ops, guardFd, Buffer.byteLength(preparedText, 'utf8'));
        if (bytes.toString('utf8') !== preparedText) throw perrno._fail('CLIENT_CONFIG_PARTIAL_APPLY');
      } catch (error) {
        guardPrimary = error;
      }
      const guardClose = _closeRetaining(guardFd);
      if (guardPrimary) throw guardPrimary;
      if (guardClose) throw perrno._fail('CLIENT_CONFIG_UPDATE_FAILED');
      // Recheck every binding immediately before the physical replacement.
      revalidate();
      const parentNow = perrno._identityOf(ops.lstatSync(scratchDir, { bigint: true }));
      if (!perrno._sameIdentity(parentNow, parentBefore)) throw perrno._ownershipLost('replace_scratch');
      const scratchNow = perrno._identityOf(ops.lstatSync(scratchPath, { bigint: true }));
      if (!perrno._sameIdentity(scratchNow, scratchIdentity)) throw perrno._ownershipLost('replace_scratch');
      // On win32, every handle this capture holds on the TARGET is released here, immediately
      // before the replacement (see the helper for why, and for what POSIX keeps).
      _releaseTargetHandleForRename();
    } catch (error) {
      if (scratchFd !== null) {
        // Same discipline as every other close here: the binding is cleared
        // BEFORE the syscall (never retried on the numeric FD) and a failed
        // close is retained as this capture's bounded observation.
        const abandonedFd = scratchFd;
        scratchFd = null;
        _closeRetaining(abandonedFd);
      }
      // Cleanup removes ONLY the scratch inode we created, while the parent
      // still matches; never an EEXIST/unidentified/replaced scratch.
      try {
        const parentNow = perrno._identityOf(ops.lstatSync(scratchDir, { bigint: true }));
        const scratchNow = perrno._identityOf(ops.lstatSync(scratchPath, { bigint: true }));
        if (scratchIdentity && perrno._sameIdentity(scratchNow, scratchIdentity) && perrno._sameIdentity(parentNow, parentBefore)) {
          ops.unlinkSync(scratchPath);
        }
      } catch { /* expected: nothing of ours left to clean up */ }
      // Nothing RAW leaves this module — the same discipline the rename
      // settle below keeps, applied to every other syscall in the scratch write/guard block. An
      // OWNED refusal is rethrown untouched (it already names itself); a raw syscall failure keeps
      // its fixed errno/SQLite CLASS on the typed error's NON-PRINTING `errnoClass` field, so the
      // printed line stays exactly ERROR_MESSAGES.CLIENT_CONFIG_UPDATE_FAILED while a later
      // diagnosis can name the failing syscall without an interceptor.
      if (S.isClientConfigError(error)) throw error;
      throw perrno._newError('CLIENT_CONFIG_UPDATE_FAILED', undefined, null, { errnoClass: perrno._errnoClass(error) });
    }

    try {
      ops.renameSync(scratchPath, state.targetPath);
    } catch (error) {
      // The rename may or may not have taken effect — reconcile by observation
      // rather than by assumption, and never delete the final or blindly
      // restore the old bytes.
      let moved = false;
      try {
        const stat = ops.lstatSync(state.targetPath, { bigint: true });
        moved = perrno._sameIdentity(perrno._identityOf(stat), scratchIdentity);
      } catch {
        moved = false;
      }
      if (!moved) {
        try {
          const scratchNow = perrno._identityOf(ops.lstatSync(scratchPath, { bigint: true }));
          if (perrno._sameIdentity(scratchNow, scratchIdentity)) ops.unlinkSync(scratchPath);
        } catch { /* expected: nothing of ours left to clean up */ }
        // CONVERT the raw failure instead of rethrowing it, so nothing raw
        // leaves this module (the same discipline every other close/effect path here already keeps).
        // The fixed errno/SQLite CLASS of the raw failure rides the typed error's NON-PRINTING
        // `errnoClass` field — a member of the frozen vocabulary the error class validates — so the
        // printed line stays exactly ERROR_MESSAGES.CLIENT_CONFIG_UPDATE_FAILED while the next
        // diagnosis can name the failure without an interceptor (a scratch probe was needed to learn
        // that this rename was `EPERM`).
        throw perrno._newError('CLIENT_CONFIG_UPDATE_FAILED', undefined, null, { errnoClass: perrno._errnoClass(error) });
      }
    }

    // Movement truth is set IMMEDIATELY after a proven rename.
    state.applied = true;
    state.text = preparedText;
    try {
      const stat = ops.lstatSync(state.targetPath, { bigint: true });
      if (!perrno._sameIdentity(perrno._identityOf(stat), scratchIdentity)) {
        state.appliedUnknown = true;
        throw perrno._fail('CLIENT_CONFIG_PARTIAL_APPLY');
      }
      state.sourceStat = stat;
      state.sourceIdentity = perrno._identityOf(stat);
      // On win32 this POSIX mode-equality refusal must not run at all.
      // libuv reports `S_IFREG|0o666` for ANY writable NTFS file and chmod on Windows can only
      // CLEAR the write bit, so the observed bits can never equal a POSIX intended mode (0o600 for
      // a CREATE, 0o644 via atomicWriteFileSync) — every CREATE was reported as a partial write
      // even though the bytes landed (a native test: `memda mcp-gateway enable` exited 1 on the first
      // write of its gateway config). POSIX keeps the comparison exactly as it was.
      //
      // What the comparison meant to prove — the written object is owner-only — is the platform
      // seam's decision on win32, never POSIX bits. The seam's owner-only proof for the
      // directories this operation owns is `assertPrivate` inside `_admitDirectoryComponent`
      // (02-errno.js:278), reached for the lock tree at 02-errno.js:742-743 and for each deferred
      // component at 02-errno.js:384 (`_materializeDeferredParents`). A target that sits OUTSIDE
      // that admitted tree (e.g. `<home>/.claude.json` beside, not under, `<home>/.memda`) is NOT
      // re-proved owner-only at the file on win32 by anything here — the same accepted posture as
      // the rest of this module, which reads no NTFS ACL. Nothing new is invented.
      if (platform !== 'win32' && perrno._modeBits(stat) !== intendedMode) {
        state.appliedUnknown = true;
        throw perrno._fail('CLIENT_CONFIG_PARTIAL_APPLY');
      }
      // Re-open the source FD on the new inode so later revalidation compares
      // against what we actually wrote.
      // The RETIRED source FD is settled first and its binding is
      // cleared BEFORE the syscall, so the freshly opened FD can never overwrite
      // it — the old code swallowed this close failure and then assigned
      // `state.sourceFd` over it, losing the fact that the OLD published inode's
      // descriptor was never proven released. The uncertainty is retained for
      // this capture's whole lifetime (see close()), and the replacement truth
      // stays `state.applied`/`state.appliedUnknown` — nothing is unlinked or
      // blindly restored after the rename.
      if (state.sourceFd !== null) {
        const retiredFd = state.sourceFd;
        state.sourceFd = null;
        _closeRetaining(retiredFd);
      }
      assertNotReserved(state.targetPath, context, ops); // before adopting the published inode
      state.sourceFd = ops.openSync(state.targetPath, 'r');
      const reopened = ops.fstatSync(state.sourceFd, { bigint: true });
      state.sourceIdentity = perrno._identityOf(reopened);
      state.bytes = _readAll(ops, state.sourceFd, reopened.size);
      state.presence = 'file';
    } catch (error) {
      if (S.isClientConfigError(error)) throw error;
      state.appliedUnknown = true;
      throw perrno._fail('CLIENT_CONFIG_PARTIAL_APPLY');
    }
    return { written: true, applied: true };
  }

  // STICKY, cached close observation: each captured handle is settled exactly
  // once, the first observation is frozen and returned on every later call, and
  // a failed close can never be reported as clean afterwards. Issues are
  // bounded fixed `{phase, code}` rows, never raw Error objects.
  // 'directory-close' is the fixed settlement phase for these captured
  // source/directory handles.
  function close() {
    if (state.closeResult) return state.closeResult;
    // Observations made EARLIER in this capture's lifetime come first —
    // a retired FD, scratch writer or read guard whose close failed during
    // replace() is the earlier truth, and a clean close of the CURRENT handles
    // must never replace it. Rows are already bounded fixed `{phase, code}`
    // observations and there is at most one row per phase.
    const issues = [...state.lifetimeIssues];
    for (const created of state.createdParentFds) {
      if (created.fd === null || created.fd === undefined) continue;
      const fd = created.fd;
      created.fd = null; // marked attempted BEFORE the syscall; never retried
      try {
        ops.closeSync(fd);
      } catch (error) {
        perrno._pushIssue(issues, 'directory-close', error);
      }
    }
    for (const key of ['sourceFd', 'parentFd']) {
      const fd = state[key];
      if (fd === null || fd === undefined) continue;
      state[key] = null; // marked attempted BEFORE the syscall; never retried
      try {
        ops.closeSync(fd);
      } catch (error) {
        perrno._pushIssue(issues, 'directory-close', error);
      }
    }
    state.closed = true;
    state.closeResult = Object.freeze({ ok: issues.length === 0, issues: Object.freeze(issues) });
    return state.closeResult;
  }

  return {
    logicalPath: state.logicalPath,
    targetPath: state.targetPath,
    presence: state.presence,
    get text() { return state.text; },
    get applied() { return state.applied === true; },
    get appliedUnknown() { return state.appliedUnknown === true; },
    prepareParents,
    revalidate,
    replace,
    close,
    context,
  };
}

// Compatibility wrapper for already-known callers (the gateway config writer's
// three-argument path and older test callers). It captures/replaces/closes a
// single target and does NOT acquire the lock itself — the real mutators hold
// the lock and pass their captured source explicitly.
function atomicWriteFileSync(filePath, text) {
  if (typeof filePath !== 'string' || !filePath) throw perrno._fail('CLIENT_CONFIG_CONTEXT_UNSUPPORTED');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const mode = fs.existsSync(filePath) ? (fs.statSync(filePath).mode & 0o777) : 0o644;
  const source = captureClientConfigFile(filePath, { allowMissing: true, newFileMode: mode });
  let result = null;
  let failure = null;
  let failurePresent = false;
  try {
    result = source.replace(String(text));
  } catch (error) {
    failure = error;
    failurePresent = true;
  }
  // The close observation is CONSUMED, not discarded: a successful write whose
  // cleanup failed is reported as such, and a real primary is never replaced.
  const closed = source.close();
  if (failurePresent) throw failure;
  if (!closed.ok) throw perrno._fail('CLIENT_CONFIG_LOCK_CLEANUP_REQUIRED');
  if (!result.written) return { written: false };
  return { written: true };
}
exports._observeSidecarIdentities = _observeSidecarIdentities;
exports._parseDecimalIdentity = _parseDecimalIdentity;
exports._contextIdentity = _contextIdentity;
exports.assertNotReserved = assertNotReserved;
exports._readAll = _readAll;
exports._decodeFatalUtf8 = _decodeFatalUtf8;
exports._writeAll = _writeAll;
exports.captureClientConfigFile = captureClientConfigFile;
exports._clientConfigSource = _clientConfigSource;
exports.atomicWriteFileSync = atomicWriteFileSync;
