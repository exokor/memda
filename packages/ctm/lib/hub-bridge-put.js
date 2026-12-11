'use strict';

// The BOX side of `fs.put` — the CTM on the SENDING machine reads the source file, slices
// it to fit the 256 KiB args cap, and drives the target op through the SAME `call()` path every
// other hub op uses, so hub choice, machine relay, grants and audit are all reused unchanged.
//
//   validate (absolute -> realpath -> regular file -> under an allowed root -> <= 64 MiB -> name)
//     -> stream the whole-file SHA-256
//     -> for each 160 KiB slice: call({ op:'fs.put', args:{ stage:'chunk', … } })
//     -> call({ … args:{ stage:'commit', … } })
//     -> on ANY refusal: ONE abort call (best effort), then the FIRST error, unchanged.
//
// Why CTM drives it and not the Memda client:
// Needs the caller session's own cwd/worktree, which lives in the CTM DB, and the per-chunk loop
// then sits next to call() where the two-instance fixture can drive it. CTM reads the file with its
// own privileges — NOT inside the agent's sandbox — so the source is confined to the session's roots
// (or a temp root); without that confinement this lane would be a way to read ~/.ssh or the CTM data
// dir. Every refusal is a NAMED code; `putFile` NEVER throws and resolves the same envelope
// shape `call()` does: `{ ok:true, result:{ path, bytes, sha256, machine, chunks } }` or
// `{ ok:false, error:{ code, message } }`.
//
// Two local-fault codes exist beyond the list, because a local fault that is not a refusal must
// still be a name: `source_unreadable` (the source changed or vanished mid-put) and `put_local_error`
// (anything else unexpected).

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { PUT_CHUNK_BYTES, PUT_MAX_BYTES, PUT_NAME_RE } = require('./hub-bridge-put-op');

// One chunk is a bounded round trip, so it never inherits the whole put's budget; the put's
// own deadline is what turns a hung lane into a named `put_deadline`.
const CHUNK_DEADLINE_MS = 30 * 1000;
const DEFAULT_DEADLINE_MS = 600 * 1000;

// Every local refusal this driver may answer with. A thrown error whose code is not here is an
// unexpected fault, reported as `put_local_error` rather than leaking a posix code (ENOENT, EACCES…).
const LOCAL_CODES = new Set([
  'source_required',
  'source_not_absolute',
  'source_not_found',
  'source_not_file',
  'source_outside_roots',
  'source_too_large',
  'source_unreadable',
  'name_invalid',
  'put_deadline',
]);

/** A refusal as this module speaks it: a code plus a message, never a bare Error. */
function _namedError(code, message) {
  return Object.assign(new Error(message), { code });
}

/** The envelope for a local refusal — the same shape `call()` answers with. */
function _envelopeFor(error) {
  const code = error && LOCAL_CODES.has(error.code) ? error.code : 'put_local_error';
  return { ok: false, error: { code, message: String((error && error.message) || code) } };
}

/** The whole-file digest, streamed so a 64 MiB put never lands on the heap in one buffer. */
function _sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/** The name to give the file on the target — the caller's, or the source basename. */
function _resolveName(rawName, realSource) {
  const name = typeof rawName === 'string' && rawName !== '' ? rawName : path.basename(realSource);
  if (!PUT_NAME_RE.test(name) || name.includes('..')) {
    throw _namedError('name_invalid', `name '${name}' is not a plain file name (letters, digits, dot, dash, underscore; no '..')`);
  }
  return name;
}

/** A root contributes only if it really resolves; a missing/unreadable one is skipped, never fatal. */
async function _realpathOrNull(fsPromises, candidate) {
  if (typeof candidate !== 'string' || !candidate.trim()) return null;
  try {
    return await fsPromises.realpath(candidate);
  } catch {
    // expected: a root that does not resolve here confines nothing -- skip it, never fail the put.
    return null;
  }
}

/**
 * The roots this box will read from — the caller session's own startup task (cwd and
 * worktree_path, realpath'd) plus the temp roots. `getStartupTask` may return undefined or throw
 * (an unknown/parked session), which is "no session roots", not a failure.
 */
async function _allowedRoots(callerSessionId, fsPromises, getStartupTask, tmpRoots) {
  let task = null;
  try {
    task = await getStartupTask(callerSessionId);
  } catch {
    // expected: no session row (or an unreadable DB row) -- the temp roots still apply.
    task = null;
  }
  let extras = [];
  try {
    extras = tmpRoots() || [];
  } catch {
    // expected: a failing tmpRoots() simply contributes no root beyond the session's own.
    extras = [];
  }
  const roots = [];
  for (const candidate of [task && task.cwd, task && task.worktree_path, ...(Array.isArray(extras) ? extras : [])]) {
    const real = await _realpathOrNull(fsPromises, candidate);
    if (real) roots.push(real);
  }
  return [...new Set(roots)];
}

/** Validate the source and return its realpath, or throw the box-side refusal for it. */
async function _confineSource(callerSessionId, rawPath, fsPromises, getStartupTask, tmpRoots) {
  const sourcePath = typeof rawPath === 'string' ? rawPath : '';
  if (!sourcePath.trim()) throw _namedError('source_required', 'sourcePath is required');
  if (!path.isAbsolute(sourcePath)) throw _namedError('source_not_absolute', `sourcePath '${sourcePath}' is not absolute`);
  let realSource = '';
  try {
    realSource = await fsPromises.realpath(sourcePath);
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      throw _namedError('source_not_found', `sourcePath '${sourcePath}' does not exist`);
    }
    throw error;
  }
  const roots = await _allowedRoots(callerSessionId, fsPromises, getStartupTask, tmpRoots);
  // realpath FIRST, then compare: a symlink inside a root that points outside it is outside it.
  const inside = roots.some((root) => realSource === root || realSource.startsWith(`${root}${path.sep}`));
  if (!inside) {
    throw _namedError('source_outside_roots', `sourcePath '${sourcePath}' is outside the caller session's roots (${roots.join(', ') || 'none'})`);
  }
  return realSource;
}

/** Read exactly `length` bytes at `offset` — one slice on the heap at a time, never the whole file. */
async function _readSlice(handle, offset, length) {
  const buffer = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(buffer, filled, length - filled, offset + filled);
    if (!bytesRead) break;
    filled += bytesRead;
  }
  if (filled !== length) {
    throw _namedError('source_unreadable', `source file ended ${length - filled} bytes early at offset ${offset + filled}`);
  }
  return buffer;
}

/**
 * `{ call, getStartupTask, fsPromises = fs.promises, tmpRoots = () => [os.tmpdir(), '/tmp'],
 * randomHex = () => crypto.randomBytes(16).toString('hex'), now = Date.now }` -> `{ putFile }`.
 * Every dep is injectable, so a unit test never touches a real hub, a real clock or the real tmp dir.
 */
function createPutFileDriver(deps = {}) {
  const d = deps && typeof deps === 'object' ? deps : {};
  const call = typeof d.call === 'function' ? d.call : null;
  const getStartupTask = typeof d.getStartupTask === 'function' ? d.getStartupTask : () => null;
  const fsPromises = d.fsPromises || fs.promises;
  const tmpRoots = typeof d.tmpRoots === 'function' ? d.tmpRoots : () => [os.tmpdir(), '/tmp'];
  const randomHex = typeof d.randomHex === 'function' ? d.randomHex : () => crypto.randomBytes(16).toString('hex');
  const now = typeof d.now === 'function' ? d.now : Date.now;

  /**
   * One `fs.put` call on the box's hub lane. `call` answers `{ok:true,result}` / `{ok:false,error}`
   * and never rejects; a missing/throwing `call` is the same named hub_unreachable a dead link gives.
   */
  async function send(args, ctx) {
    if (!call) return { ok: false, error: { code: 'hub_unreachable', message: 'bridge_not_wired' } };
    try {
      const sent = await call({
        callerSessionId: ctx.callerSessionId,
        op: 'fs.put',
        args,
        machine: ctx.machine,
        deadlineMs: ctx.deadlineMs,
      });
      if (sent && typeof sent === 'object' && typeof sent.ok === 'boolean') return sent;
      return { ok: false, error: { code: 'hub_unreachable', message: 'empty_response' } };
    } catch (error) {
      // REPORT via the refusal: the lane contract is "never rejects", so a throw is a broken link.
      return { ok: false, error: { code: 'hub_unreachable', message: String((error && error.message) || 'call_failed') } };
    }
  }

  /** Best effort and outcome-blind — the caller is about to see the ORIGINAL error either way. */
  async function abort(uploadId, name, callerSessionId, machine, remaining) {
    try {
      await send(
        { stage: 'abort', uploadId, name },
        { callerSessionId, machine, deadlineMs: Math.max(1, Math.min(CHUNK_DEADLINE_MS, remaining)) },
      );
    } catch {
      // expected: an abort that fails (or a send that throws) is retried by the next offset-0 sweep.
    }
  }

  /**
   * Copy one file to the target machine. Resolves the call() envelope; never throws.
   */
  async function putFile(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const callerSessionId = opts.callerSessionId;
    const machine = typeof opts.machine === 'string' ? opts.machine : '';
    const overwrite = opts.overwrite === true;
    const budget = Number.isFinite(Number(opts.deadlineMs)) && Number(opts.deadlineMs) > 0
      ? Number(opts.deadlineMs)
      : DEFAULT_DEADLINE_MS;
    const startedAt = Number(now()) || 0;
    const remaining = () => startedAt + budget - (Number(now()) || 0);

    let uploadId = '';
    let name = '';
    let handle = null;
    // The abort is owed from the moment the FIRST chunk may have landed on the target.
    let uploadStarted = false;
    try {
      const realSource = await _confineSource(callerSessionId, opts.sourcePath, fsPromises, getStartupTask, tmpRoots);
      const stat = await fsPromises.lstat(realSource);
      if (!stat.isFile()) throw _namedError('source_not_file', `sourcePath '${opts.sourcePath}' is not a regular file`);
      const size = Number(stat.size) || 0;
      // The cap is checked BEFORE a byte is read, hashed or sent.
      if (size > PUT_MAX_BYTES) {
        throw _namedError('source_too_large', `sourcePath '${opts.sourcePath}' is ${size} bytes, over the ${PUT_MAX_BYTES}-byte cap`);
      }
      name = _resolveName(opts.name, realSource);
      const sha256 = await _sha256File(realSource);
      uploadId = String(randomHex());
      uploadStarted = true;

      let chunks = 0;
      let offset = 0;
      handle = await fsPromises.open(realSource, 'r');
      while (offset < size) {
        // The put's own deadline is checked BEFORE the next call, so a slow target is a named
        // put_deadline rather than a partial upload the caller cannot explain.
        if (remaining() <= 0) {
          throw _namedError('put_deadline', `put of '${opts.sourcePath}' exceeded its ${budget} ms deadline after ${offset} bytes`);
        }
        const length = Math.min(PUT_CHUNK_BYTES, size - offset);
        const slice = await _readSlice(handle, offset, length);
        const sent = await send(
          { stage: 'chunk', uploadId, name, offset, data: slice.toString('base64'), chunkSha256: crypto.createHash('sha256').update(slice).digest('hex') },
          { callerSessionId, machine, deadlineMs: Math.min(CHUNK_DEADLINE_MS, remaining()) },
        );
        // The FIRST refusal is the answer — its code AND its extra fields (tier, pendingId) are what
        // the agent's approval hint is built from, so they are returned untouched.
        if (sent.ok !== true) {
          await abort(uploadId, name, callerSessionId, machine, remaining());
          return sent;
        }
        offset += slice.length;
        chunks += 1;
      }

      if (remaining() <= 0) {
        throw _namedError('put_deadline', `put of '${opts.sourcePath}' exceeded its ${budget} ms deadline before commit`);
      }
      const committed = await send(
        { stage: 'commit', uploadId, name, size, sha256, overwrite },
        { callerSessionId, machine, deadlineMs: Math.min(CHUNK_DEADLINE_MS, remaining()) },
      );
      if (committed.ok !== true) {
        await abort(uploadId, name, callerSessionId, machine, remaining());
        return committed;
      }
      uploadStarted = false;
      const result = committed.result && typeof committed.result === 'object' ? committed.result : {};
      return {
        ok: true,
        result: {
          // The TARGET's answer is the truth about where the file landed; the computed values are
          // only a fallback for a lane that answered without them.
          path: result.path === undefined ? null : result.path,
          bytes: Number.isFinite(Number(result.bytes)) ? Number(result.bytes) : size,
          sha256: typeof result.sha256 === 'string' && result.sha256 ? result.sha256 : sha256,
          machine,
          chunks,
        },
      };
    } catch (error) {
      if (uploadStarted) await abort(uploadId, name, callerSessionId, machine, remaining());
      return _envelopeFor(error);
    } finally {
      if (handle) {
        try {
          await handle.close();
        } catch {
          // expected: a handle whose file was already renamed/unlinked releases with the process.
        }
      }
    }
  }

  return { putFile };
}

module.exports = { createPutFileDriver };
