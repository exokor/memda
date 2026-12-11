'use strict';

// The TARGET side of the bridge op `fs.put` — the one op through which a box hands a file to the
// machine that dialled it (the hub), in chunks, over the lane this package already owns.
//
//   box --chunk{uploadId,name,offset,data(160 KiB base64),chunkSha256}--> target
//   box --commit{uploadId,name,size,sha256,overwrite}--> target   (fsync part -> chmod -> rename)
//   box --abort{uploadId,name}--> target                          (best effort, after any failure)
//
// Why an op and not a shell trick: the bridge's only carrier is a JSON args object capped at 256 KiB
// (lib/hub-bridge.js ARGS_MAX_BYTES), while a shell-level copy lands wherever the shell points, with no
// hash and no audit row. The
// invariants here are as designed, and every one of them is a refusal rather than a compromise:
//
//   The destination is DERIVED, never supplied: <dataDir>/hub-inbox/<sessionDir>/<name>, dirs
//       0o700 and files 0o600. The caller names no directory.
//   The name is a validated BASENAME (no separators, no hidden file, no '..').
//   Bytes go to a part file; nothing is visible under the final name until the whole-file
//       SHA-256 has been re-read from disk and an atomic rename commits it.
//   The 64 MiB cap is checked before a byte is written (the box driver checks it too).
//   The offset-0 chunk sweeps stale parts (1 h) and stale inbox files (7 d), bounded and
//       best-effort: a sweep fault never fails the chunk.
//
// Tier `exec`: a session that may already run arbitrary shell on this machine may write a file
// here, so a separate "write" tier would be a boundary in name only.
//
// Every refusal is `Object.assign(new Error(msg), { code })` — the shape lib/hub-bridge.js maps into
// its error frame (lib/hub-bridge-ops.js `_namedError`), never a generic op_failed.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { getDataDir } = require('./data-dir');

// PUT_CHUNK_BYTES is the BOX driver's slice size (218,456 B of base64 inside the 262,144 B
// args cap); the op itself is bounded by PUT_MAX_BYTES only, so a driver may slice smaller.
const PUT_CHUNK_BYTES = 160 * 1024;
const PUT_MAX_BYTES = 64 * 1024 * 1024;
const PUT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PUT_UPLOAD_ID_RE = /^[a-f0-9]{32}$/;
const PUT_PART_MAX_AGE_MS = 60 * 60 * 1000;
const PUT_FILE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const PUT_SWEEP_MAX_UNLINKS = 500;

// The inbox root under the data dir, the session-dir filter, and the part-file shape.
const INBOX_DIR_NAME = 'hub-inbox';
const SESSION_DIR_MAX_CHARS = 64;
const SESSION_DIR_STRIP_RE = /[^A-Za-z0-9-]/g;
const PART_PREFIX = '.put-';
const PART_SUFFIX = '.part';
const PUT_PART_RE = /^\.put-.+\.part$/;
// One segment of the RELATIVE `subdir` an inbox joins under its root — a plain name, never a
// separator, never `.`/`..`, never empty. Every existing session dir ([A-Za-z0-9-], ≤64 chars) passes.
const PUT_SUBDIR_SEGMENT_RE = /^[A-Za-z0-9._-]{1,128}$/;

const STAGES = new Set(['chunk', 'commit', 'abort']);

/** A refusal as the lane speaks it: the code rides the error, never the message. */
function _namedError(code, message) {
  return Object.assign(new Error(message), { code });
}

function _sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/** A caller-supplied digest, normalised (hex is case-insensitive; anything else is a mismatch). */
function _digest(value) {
  return String(value == null ? '' : value).trim().toLowerCase();
}

function _isEnoent(error) {
  return !!error && error.code === 'ENOENT';
}

/**
 * Stream the part file through SHA-256. Streaming keeps a 64 MiB commit off the heap — the
 * whole-file check must not be the thing that makes a large put expensive.
 */
function _hashFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * The bounded, best-effort sweep under <dataDir>/hub-inbox/*, run by the offset-0 chunk. Parts
 * (.put-*.part) older than an hour and any other regular file older than 7 days are unlinked, at
 * most PUT_SWEEP_MAX_UNLINKS per run. Symlinks are never followed (lstat, and a link is not a
 * regular file), so a planted link can never make this unlink its target.
 *
 * It NEVER throws: the sweep is housekeeping, and a chunk the caller paid for must not fail because
 * an unrelated directory was unreadable.
 */
async function _sweepInbox(fsPromises, inboxRoot, nowMs) {
  let top = [];
  try {
    top = await fsPromises.readdir(inboxRoot, { withFileTypes: true });
  } catch {
    // expected: no hub-inbox yet -- the first put creates it, and there is nothing to sweep.
    return;
  }
  let unlinked = 0;
  for (const dirent of top) {
    if (unlinked >= PUT_SWEEP_MAX_UNLINKS) return;
    // A session dir is a real directory; a symlink (or a stray file) under the inbox is not swept
    // into, so `hub-inbox` can never reach outside itself.
    if (!dirent.isDirectory()) continue;
    const dirPath = path.join(inboxRoot, dirent.name);
    let entries = [];
    try {
      entries = await fsPromises.readdir(dirPath, { withFileTypes: true });
    } catch {
      // REPORT via skip: an unreadable session dir is left alone; the chunk still succeeds.
      continue;
    }
    for (const entry of entries) {
      if (unlinked >= PUT_SWEEP_MAX_UNLINKS) return;
      const full = path.join(dirPath, entry.name);
      let stat = null;
      try {
        stat = await fsPromises.lstat(full);
      } catch {
        // REPORT via skip: an entry that vanished between readdir and lstat is already gone.
        continue;
      }
      if (!stat.isFile()) continue; // never follow a symlink: lstat, and a link is not a file
      const ageMs = Number(nowMs) - Number(stat.mtimeMs);
      const maxAgeMs = PUT_PART_RE.test(entry.name) ? PUT_PART_MAX_AGE_MS : PUT_FILE_MAX_AGE_MS;
      if (!(ageMs > maxAgeMs)) continue;
      try {
        await fsPromises.unlink(full);
        unlinked += 1;
      } catch {
        // REPORT via skip: an unlink that fails (permissions, a race) is retried by the next sweep.
        continue;
      }
    }
  }
}

/**
 * Fsync the directory the rename landed in, so the new name survives a crash. Not every
 * platform fsyncs a directory fd; the ones that refuse are ignored, the rename above is atomic
 * either way. Any other fault is real and propagates.
 */
async function _fsyncDir(fsPromises, dirPath) {
  let handle = null;
  try {
    handle = await fsPromises.open(dirPath, 'r');
    await handle.sync();
  } catch (error) {
    const code = error && error.code;
    if (code === 'EISDIR' || code === 'EPERM' || code === 'EINVAL') {
      // expected: this platform refuses a directory fsync -- the rename above is still atomic.
      return;
    }
    throw error;
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // expected: the handle is released with the process.
      }
    }
  }
}

/**
 * The SHARED chunked-inbox core — the derived
 * destination, the part file, the whole-file SHA-256 re-read, the atomic rename and the bounded
 * sweep, exactly as `fs.put` has always written them, with the root, the cap and the name rule
 * lifted to parameters. Two ops ride it: `fs.put` (`<dataDir>/hub-inbox/<sessionDir>`, 64 MiB) and
 * `landing.forward` (`<dataDir>/landing-inbox/<from>/<jobId>`, 64 MiB bundle / 1 MiB proofs).
 *
 * `subdir` is a RELATIVE path of plain segments (each `[A-Za-z0-9._-]`, never `.` or `..`, at most
 * 128 chars), joined under `rootDir`; nothing else is honoured, so a caller names no directory
 * outside its own.
 *
 * Every value carries the `ok: true` rider. `createFsPutOp` strips that one key, so the `fs.put`
 * op's own result — what the box driver and the existing tests read — is byte-for-byte what it was.
 *
 * @returns {{ chunk: Function, commit: Function, abort: Function, dirFor: Function }}
 */
function createChunkedInbox(deps = {}) {
  const d = deps && typeof deps === 'object' ? deps : {};
  const rootDir = String(d.rootDir == null ? '' : d.rootDir);
  if (!rootDir) throw new TypeError('createChunkedInbox: rootDir is required');
  const maxBytes = Number.isInteger(d.maxBytes) && d.maxBytes > 0 ? d.maxBytes : PUT_MAX_BYTES;
  const nameRe = d.nameRe instanceof RegExp ? d.nameRe : PUT_NAME_RE;
  const tooLargeCode = typeof d.tooLargeCode === 'string' && d.tooLargeCode ? d.tooLargeCode : 'put_too_large';
  const fsPromises = d.fsPromises || fs.promises;
  const now = typeof d.now === 'function' ? d.now : Date.now;

  /** The caller's own relative path, or `subdir_invalid`. Never an absolute or escaping path. */
  function subdirOf(value) {
    const raw = typeof value === 'string' ? value : '';
    const parts = raw.split('/');
    if (!raw || path.isAbsolute(raw) || parts.some((part) => !PUT_SUBDIR_SEGMENT_RE.test(part) || part === '.' || part === '..')) {
      throw _namedError('subdir_invalid', `subdir ${JSON.stringify(raw)} is not a relative path of plain segments inside the inbox`);
    }
    return raw;
  }

  /** The directory a `subdir` resolves to under this inbox's root — the ONE derivation both ops use. */
  function dirFor(value) {
    const rel = subdirOf(value);
    const dir = path.join(rootDir, rel);
    if (dir !== rootDir && !dir.startsWith(rootDir + path.sep)) {
      throw _namedError('subdir_invalid', `subdir ${JSON.stringify(rel)} escapes the inbox root`);
    }
    return dir;
  }

  /** Created 0o700 (the mode is umask-filtered, so it is pinned). */
  async function ensureDir(dir) {
    await fsPromises.mkdir(dir, { recursive: true, mode: 0o700 });
    await fsPromises.chmod(dir, 0o700);
  }

  function partPathFor(dir, uploadId) {
    return path.join(dir, `${PART_PREFIX}${uploadId}${PART_SUFFIX}`);
  }

  /** A per-call cap (`max`), falling back to this inbox's own ceiling. */
  function capFor(value) {
    return Number.isInteger(value) && value > 0 ? value : maxBytes;
  }

  /** `{ subdir, name, uploadId, offset, data, chunkSha256, max? }` -> `{ ok:true, received }`. */
  async function chunk(args) {
    const a = args && typeof args === 'object' ? args : {};
    const dir = dirFor(a.subdir);
    const uploadId = _uploadId(a.uploadId);
    const name = _name(a.name, nameRe); // Validated here too, so a bad name never reaches the inbox
    const raw = Buffer.from(typeof a.data === 'string' ? a.data : '', 'base64');
    const expectedDigest = _digest(a.chunkSha256);
    const actualDigest = _sha256Hex(raw);
    if (actualDigest !== expectedDigest) {
      throw _namedError('chunk_sha256_mismatch', `${name}: chunk sha256 ${actualDigest} is not ${expectedDigest || '(none)'}`);
    }
    const offset = Number(a.offset);
    if (!Number.isInteger(offset) || offset < 0) {
      throw _namedError('offset_mismatch', `${name}: offset must be a non-negative integer (got ${String(a.offset)})`);
    }
    // The cap is checked BEFORE anything is created or written.
    const cap = capFor(a.max);
    if (offset + raw.length > cap) {
      throw _namedError(tooLargeCode, `${name}: ${offset} + ${raw.length} bytes exceeds the ${cap}-byte cap`);
    }
    await ensureDir(dir);
    const partPath = partPathFor(dir, uploadId);

    let handle = null;
    if (offset === 0) {
      // The sweep rides the FIRST chunk of an upload, before that upload's own part exists.
      await _sweepInbox(fsPromises, rootDir, now());
      try {
        handle = await fsPromises.open(partPath, 'wx', 0o600);
      } catch (error) {
        if (error && error.code === 'EEXIST') {
          throw _namedError('upload_exists', `${name}: upload ${uploadId} already has a part file`);
        }
        throw error;
      }
    } else {
      try {
        handle = await fsPromises.open(partPath, 'r+', 0o600);
      } catch (error) {
        if (_isEnoent(error)) {
          throw _namedError('upload_not_found', `${name}: no part file for upload ${uploadId} at offset ${offset}`);
        }
        throw error;
      }
    }

    try {
      if (offset > 0) {
        // The offset is checked against what is ALREADY on disk — a replayed or gapped chunk is
        // a refusal, never an interleaved write.
        const onDisk = await handle.stat();
        if (Number(onDisk.size) !== offset) {
          throw _namedError('offset_mismatch', `${name}: part file holds ${Number(onDisk.size)} bytes, not the ${offset} this chunk continues`);
        }
      }
      if (raw.length) await handle.write(raw, 0, raw.length, offset);
      const stat = await handle.stat();
      return { ok: true, received: Number(stat.size) || 0 };
    } finally {
      await _closeQuietly(handle);
    }
  }

  /** `{ subdir, name, uploadId, size, sha256, overwrite? }` -> `{ ok:true, path, bytes, sha256 }`. */
  async function commit(args) {
    const a = args && typeof args === 'object' ? args : {};
    const dir = dirFor(a.subdir);
    const uploadId = _uploadId(a.uploadId);
    const name = _name(a.name, nameRe);
    const size = Number(a.size);
    const overwrite = a.overwrite === true;
    await ensureDir(dir);
    const partPath = partPathFor(dir, uploadId);
    const finalPath = path.join(dir, name);

    let partStat = null;
    try {
      partStat = await fsPromises.lstat(partPath);
    } catch (error) {
      if (!_isEnoent(error)) throw error;
    }
    if (!partStat) {
      // An EMPTY file is legitimate — one commit, no chunk. The part is created here so the
      // commit path below (fsync -> rename) is byte-for-byte the non-empty one.
      if (size !== 0) {
        throw _namedError('upload_not_found', `${name}: no part file for upload ${uploadId}`);
      }
      try {
        const empty = await fsPromises.open(partPath, 'wx', 0o600);
        await _closeQuietly(empty);
      } catch (error) {
        // A concurrent commit of the same upload created it first: that part is the one to commit.
        if (!error || error.code !== 'EEXIST') throw error;
      }
      partStat = await fsPromises.lstat(partPath);
    }

    if (Number(partStat.size) !== size) {
      await _unlinkQuietly(fsPromises, partPath);
      throw _namedError('size_mismatch', `${name}: part file holds ${Number(partStat.size)} bytes, not the ${String(a.size)} the commit claims`);
    }
    const digest = await _hashFile(partPath);
    const expectedDigest = _digest(a.sha256);
    if (digest !== expectedDigest) {
      await _unlinkQuietly(fsPromises, partPath);
      throw _namedError('sha256_mismatch', `${name}: part file hashes to ${digest}, not ${expectedDigest || '(none)'}`);
    }

    // An existing DIRECTORY at the final name is always refused (a rename onto it would fail
    // anyway, and the caller must not be told a directory was replaced); an existing file needs
    // `overwrite: true`. lstat, never stat: a symlink is replaced, not followed.
    let destStat = null;
    try {
      destStat = await fsPromises.lstat(finalPath);
    } catch (error) {
      if (!_isEnoent(error)) throw error;
    }
    if (destStat && destStat.isDirectory()) {
      await _unlinkQuietly(fsPromises, partPath);
      throw _namedError('dest_is_directory', `${name}: a directory already exists at the destination`);
    }
    if (destStat && !overwrite) {
      await _unlinkQuietly(fsPromises, partPath);
      throw _namedError('dest_exists', `${name}: a file already exists at the destination (pass overwrite: true to replace it)`);
    }

    // Fsync the bytes, pin the mode, then the atomic rename, then the directory fsync — a
    // reader never sees a partial file under the final name.
    const handle = await fsPromises.open(partPath, 'r+');
    try {
      await handle.sync();
    } finally {
      await _closeQuietly(handle);
    }
    await fsPromises.chmod(partPath, 0o600);
    await fsPromises.rename(partPath, finalPath);
    await _fsyncDir(fsPromises, dir);
    return { ok: true, path: finalPath, bytes: size, sha256: digest };
  }

  /** `{ subdir, name, uploadId }` -> `{ ok:true, removed: true|false }` (best effort). */
  async function abort(args) {
    const a = args && typeof args === 'object' ? args : {};
    const dir = dirFor(a.subdir);
    const uploadId = _uploadId(a.uploadId);
    _name(a.name, nameRe);
    try {
      await fsPromises.unlink(partPathFor(dir, uploadId));
      return { ok: true, removed: true };
    } catch (error) {
      if (_isEnoent(error)) return { ok: true, removed: false };
      throw error;
    }
  }

  return { chunk, commit, abort, dirFor };
}

/** The `ok:true` rider is the inbox's own answer; `fs.put`'s result is the bare value. */
function _stripOk(value) {
  const { ok, ...rest } = value;
  return ok === true ? rest : value;
}

/**
 * The `fs.put` op. `deps` is `{ fsPromises = fs.promises, dataDir = () => getDataDir(),
 * now = Date.now }` — every one injectable, so a unit test never touches the real data dir or the
 * wall clock.
 *
 * The chunk/commit/abort bodies moved to
 * `createChunkedInbox` above, so `fs.put` and `landing.forward` write files the same way. The op's
 * own behaviour and codes are unchanged — the inbox's `ok` rider is stripped here.
 */
function createFsPutOp(deps = {}) {
  const d = deps && typeof deps === 'object' ? deps : {};
  const dataDir = typeof d.dataDir === 'function' ? d.dataDir : getDataDir;

  /** The caller's own session directory name, or `caller_invalid`. Never a caller-supplied path. */
  function sessionDirName(callCtx) {
    const raw = callCtx && typeof callCtx === 'object' ? callCtx.callerSessionId : '';
    const filtered = String(raw == null ? '' : raw).replace(SESSION_DIR_STRIP_RE, '').slice(0, SESSION_DIR_MAX_CHARS);
    if (!filtered) {
      throw _namedError('caller_invalid', `caller session '${String(raw == null ? '' : raw)}' names no usable hub-inbox directory`);
    }
    return filtered;
  }

  return {
    tier: 'exec',
    run: async (rawArgs, callCtx = {}) => {
      const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
      const stage = typeof args.stage === 'string' ? args.stage : '';
      if (!STAGES.has(stage)) {
        throw _namedError('stage_invalid', `stage must be one of chunk, commit, abort (got ${JSON.stringify(args.stage)})`);
      }
      // The inbox root is read at CALL time (like `dataDir()` always was), so a caller that
      // points the data dir at a temp directory between calls is honoured.
      const inbox = createChunkedInbox({
        rootDir: path.join(String(dataDir()), INBOX_DIR_NAME),
        fsPromises: d.fsPromises,
        now: d.now,
      });
      const subdir = sessionDirName(callCtx);
      if (stage === 'chunk') return _stripOk(await inbox.chunk({ ...args, subdir }));
      if (stage === 'commit') return _stripOk(await inbox.commit({ ...args, subdir }));
      return _stripOk(await inbox.abort({ ...args, subdir }));
    },
    /**
     * `runLocalOp` skips the audit row when this returns false. A SUCCESSFUL chunk is the one
     * unaudited case — a 64 MiB put is ~410 chunks, and the commit row already names the file; every
     * commit, every abort and every failed chunk is written.
     */
    audit: (args, outcome) => {
      const stage = args && typeof args === 'object' ? args.stage : '';
      return stage !== 'chunk' || !(outcome && outcome.ok);
    },
  };
}

/** A basename this inbox will accept, or `name_invalid`. */
function _name(value, nameRe = PUT_NAME_RE) {
  const name = typeof value === 'string' ? value : '';
  if (!nameRe.test(name) || name.includes('..')) {
    throw _namedError('name_invalid', `name '${name}' is not a plain file name (letters, digits, dot, dash, underscore; no '..')`);
  }
  return name;
}

/** The upload id is the driver's 16 random bytes in hex — never a caller-chosen path fragment. */
function _uploadId(value) {
  const uploadId = typeof value === 'string' ? value : '';
  if (!PUT_UPLOAD_ID_RE.test(uploadId)) {
    throw _namedError('upload_id_invalid', `uploadId '${uploadId}' is not 32 lowercase hex characters`);
  }
  return uploadId;
}

/** Close a handle without letting a released descriptor turn into a failure. */
async function _closeQuietly(handle) {
  try {
    await handle.close();
  } catch {
    // expected: a handle whose file was already unlinked/renamed still releases with the process.
  }
}

async function _unlinkQuietly(fsPromises, filePath) {
  try {
    await fsPromises.unlink(filePath);
  } catch {
    // expected: the part file could not be removed -- the caller is about to see a NAMED refusal
    // either way, and the next offset-0 chunk's sweep (or the caller's own abort) clears it.
  }
}

module.exports = {
  createFsPutOp,
  createChunkedInbox,
  PUT_CHUNK_BYTES,
  PUT_MAX_BYTES,
  PUT_NAME_RE,
  PUT_UPLOAD_ID_RE,
  PUT_PART_MAX_AGE_MS,
  PUT_FILE_MAX_AGE_MS,
  PUT_SWEEP_MAX_UNLINKS,
};
