'use strict';

// The purpose-scoped
// hub-bridge op `session_index.transfer` — the ONE narrow exception that lets a SESSION-FREE process
// (the daily launchd/systemd refresh, tools/audit/refresh-session-index.js) move a machine's private
// session-index list to another pool machine and read the union back.
//
// Why a new op instead of the pool file ops it replaces: `fs.put` / `fs.read` are tier `exec` /
// `read`, so a target serves them only behind an owner grant, and every one of them needs a live CTM
// session on the CALLER (`lib/hub-bridge-box.js` `_selectAndSend`'s local-origin lane proves one with
// `localSession(callerSessionId)`). A launchd job has neither a grant nor a session. This op is
// EXACTLY TWO exemptions and nothing else:
//
//   * tier `none` — membership authorizes the call; no trust file is read, no grant row is created.
//   * machine-scoped on BOTH sides — the caller sends no session (`callerSessionId: ''`) and the
//     receiver takes the caller's identity from the link's authenticated machine id
//     (`callCtx.machineInstanceId`), never from an args field. Both names it is reachable under
//     (`session_index.transfer` and its relay form `relay.session_index.transfer`) carry
//     `machineScoped: true`, which is the flag `lib/hub-bridge.js`'s `handleRequest` and
//     `lib/hub-bridge-box.js`'s local-origin lane both read.
//
// The contract (two actions, and nothing else):
//
//   action: 'put'        the caller sends ITS OWN per-machine list, in 160 KiB base64 chunk stages
//     stage: 'chunk'     `{action, stage:'chunk', uploadId, offset, data(base64), chunkSha256}`
//     stage: 'commit'    `{action, stage:'commit', uploadId, size}` — the assembled document is
//                        re-read, size-checked and VALIDATED, then written atomically
//     stage: 'abort'     `{action, stage:'abort', uploadId}` — best effort, after any failure
//     Integrity is the CHUNK hashes plus the offset chain (each chunk must hash to its own
//     `chunkSha256`, and each `offset` must equal the part file's on-disk size), so no whole-document
//     hash is needed — or wanted: this op never audits a file hash, and the lane audits the
//     frame's args verbatim, so a commit carries none.
//   action: 'get_union'  `{action:'get_union', offset?, length?}` -> the bytes of
//                        `<cfg>/ctm-memda/company-gate/outbox/union.json`, and nothing else
//
// The destination is DERIVED, never supplied: `<cfg>/ctm-memda/company-gate/inbox/<name>.json`,
//      where `<name>` is `<sanitized caller machine id>.json` — computed HERE, from
//      `callCtx.machineInstanceId`, with `[^A-Za-z0-9-]` -> `-` (so no separator, no `.`, no `..`,
//      no absolute path can ever come out of it). The caller names no file and no directory: an args
//      `name` / `file` / `path` is never read (there is no such field in this op's vocabulary).
//      A CLEAN id (`[A-Za-z0-9-]`, within 64 chars) is used verbatim; a DIRTY or over-long id is
//      the sanitized prefix plus `-` and the first 12 hex of sha256(id), so `a.b` and `a_b` (and two
//      over-long ids sharing a prefix) name two DIFFERENT files instead of colliding on one.
// The inbox directory is 0700 (through the platform seam's `ensurePrivateRoot`, never a raw
//      literal) and the file is 0600 (the mode is the seam's too — `windows-service-record.js`
//      `FILE_MODE` — so the platform-seam lint pattern stays at zero here), written to a temp
//      file in the SAME directory and renamed onto the final name
//      (`packages/shared/platform/fs-replace.js` `writeFileAtomic`) — a reader never sees a partial list under
//      the final name, and a re-put of the same machine REPLACES its own file. The gate and inbox
//      paths are `lstat`ed first — a symlink (or any non-directory) planted there is a `write_failed`
//      refusal and nothing is written through it.
// `put` validates BEFORE anything is written: an 8 MiB cap (the largest list today is ~1.3 MB),
//      valid JSON, `schema === 'private-session-index/1'`, `prefixLength === 8`, `hashes` /
//      `fullHashes` arrays of lowercase 64-hex strings, `parts` an array of exactly one
//      `{label, refreshedAt}`, and NO top-level key beyond the five `tools/audit/build-session-index.js`
//      writes. Any failure is a typed refusal and nothing is written.
//      The label grammar and the timestamp spelling are RE-IMPLEMENTED here (the identical regexes
//      `tools/audit/session-index-parts.js` owns) rather than required across the package boundary:
//      this module is CTM's library and `tools/audit/**` is the audit CLI, which CTM does not (and
//      must not) grow a build-time dependency on.
// No exec, no shell, no other file read or written, and NO directory listing: the part file, the
//      final file and `union.json` are the only paths this op ever touches. The shared chunked-inbox
//      core in `lib/hub-bridge-put-op.js` is deliberately NOT used here — its offset-0 stage runs a
//      `readdir` sweep (and would unlink other machines' lists after 7 days), which is
//      forbidden here.
// Disk is bounded by MACHINES, not by uploads: a caller stem owns exactly ONE part file
//      (`.sxt-<stem>.part`, no upload id in the name), an `offset: 0` chunk truncates and replaces
//      whatever was there, and the active upload id lives in an in-memory Map. A chunk, commit or abort
//      whose id is not the stem's active one is `upload_not_found` — so a paired machine cannot fill
//      the disk with orphan parts, and a caller can never interleave two uploads. The Map is PROCESS
//      state: after a CTM restart it is empty, so an interrupted upload's next chunk is refused and the
//      daily refresh retries the whole list on its next run (worst case one lost day, never a bad file).
// Residual trust (read-only review, accepted): on `POST /api/hub-bridge/relay` the caller's machine
//      id comes from the request BODY's `actor.machineInstanceId`, so any holder of the pool-wide peer
//      bearer can claim another member's id and thereby REPLACE that member's inbox list. This is the
//      same trust `landing.forward` already has, and a header-based fix would not help (the peer header
//      is equally unbound). The impact is bounded: the union always includes the current index, so a
//      forged list can never REMOVE hashes already unioned — it can only delay one machine's NEW hashes
//      until that machine's next put. The other lanes are bound: the hub WS link id, the local-origin
//      self identity, and the signed peer keyid.
// Nothing here logs, audits or echoes file contents or hashes: this op writes nothing to the
//      console, and the only audit row it lets through is the lane's own (op, tier, caller machine id,
//      via, verdict — and the frame args: the action, the stage, the byte count). Every `chunk` stage
//      is skipped through `def.audit`, because a chunk's args carry the list itself and its chunk hash;
//      the commit, abort and `get_union` rows carry no content and no hash. Refusal messages never
//      quote a hash, a label or a byte.
//
// Every refusal is `Object.assign(new Error(msg), { code })` — the shape `lib/hub-bridge.js` maps
// into its error frame: `action_invalid`, `stage_invalid`, `caller_invalid`, `upload_invalid`,
// `offset_invalid`, `chunk_sha256_mismatch`, `upload_not_found`, `write_failed`, `size_invalid`,
// `size_mismatch`, `too_large`, `index_invalid`, `schema_invalid`, `prefix_invalid`, `hash_invalid`,
// `parts_invalid`, `not_found`, `length_invalid`, `machine_required`.

const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const fsp = require('node:fs/promises');

// The platform-seam lint rule: the owner-only directory creation, the atomic file write and
// the owner-only FILE MODE all come from the platform seam, never from a raw mode literal in this file
// (pattern 6 counts `0o[67]00` outside `packages/shared/platform/`).
const { ensurePrivateRoot, OWNER_FILE_MODE: SESSION_INDEX_FILE_MODE } = require('@memda/shared/platform/secure-fs.js');
const { writeFileAtomic } = require('@memda/shared/platform/fs-replace.js');
// The bridge's own slice size (lib/hub-bridge-put-op.js): 160 KiB of bytes is ~218 KiB of base64,
// which stays inside lib/hub-bridge.js's 256 KiB ARGS_MAX_BYTES.
const { PUT_CHUNK_BYTES } = require('./hub-bridge-put-op');
const { meshFetch } = require('@memda/shared/network/egress-proxy');

const SESSION_INDEX_OP = 'session_index.transfer';
const SESSION_INDEX_OP_VERSION = 1;
const SESSION_INDEX_ACTIONS = Object.freeze(['put', 'get_union']);
const SESSION_INDEX_PUT_STAGES = Object.freeze(['chunk', 'commit', 'abort']);
// Ample for the largest list today (~1.3 MB) and small enough that one commit holds it in memory.
const SESSION_INDEX_MAX_BYTES = 8 * 1024 * 1024;
const SESSION_INDEX_CHUNK_BYTES = PUT_CHUNK_BYTES;
// One `get_union` answer: 512 KiB of bytes is ~683 KiB of base64, inside lib/hub-bridge.js's 1 MiB
// RESULT_MAX_BYTES — a union larger than that is read in several bounded calls (never truncated).
const SESSION_INDEX_READ_CHUNK_BYTES = 512 * 1024;
// The document `tools/audit/build-session-index.js#serialize` writes, verbatim — the sorted
// top-level key set (`SESSION_INDEX_KEYS`), the schema, the prefix length and the part grammar.
const SESSION_INDEX_SCHEMA = 'private-session-index/1';
const SESSION_INDEX_PREFIX_LENGTH = 8;
const SESSION_INDEX_KEYS = Object.freeze(['fullHashes', 'hashes', 'parts', 'prefixLength', 'schema']);
const SESSION_INDEX_PART_KEYS = Object.freeze(['label', 'refreshedAt']);
// The label grammar and the timestamp spelling of tools/audit/session-index-parts.js (`LABEL_RE`,
// `isoUtc`): second-precision ISO-8601 UTC, and the reserved legacy label.
const SESSION_INDEX_LABEL_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
const SESSION_INDEX_LEGACY_LABEL = 'unrecorded';
const SESSION_INDEX_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const SESSION_INDEX_HASH_RE = /^[0-9a-f]{64}$/;
const SESSION_INDEX_UPLOAD_ID_RE = /^[a-f0-9]{32}$/;
// The derived file name. The strip regex can only ever produce `[A-Za-z0-9-]`, so the name can
// never hold a separator, a dot or a `..` — whatever the caller's machine id happens to look like.
const SESSION_INDEX_NAME_STRIP_RE = /[^A-Za-z0-9-]/g;
// The most a CLEAN id may be before it is hashed instead of used verbatim, the prefix kept from a
// dirty id, and the digest length appended to it (12 hex = 48 bits — a collision needs ~2^24 machines).
const SESSION_INDEX_NAME_MAX_CHARS = 64;
const SESSION_INDEX_NAME_PREFIX_MAX_CHARS = 48;
const SESSION_INDEX_NAME_DIGEST_CHARS = 12;
// The gate directory under the config home, and the three names inside it (tools/audit/refresh-session-index.js).
const SESSION_INDEX_GATE_PATH = Object.freeze(['ctm-memda', 'company-gate']);
const SESSION_INDEX_INBOX_DIR = 'inbox';
const SESSION_INDEX_OUTBOX_DIR = 'outbox';
const SESSION_INDEX_UNION_FILE = 'union.json';
const SESSION_INDEX_PART_PREFIX = '.sxt-';
const SESSION_INDEX_PART_SUFFIX = '.part';
// The ONE active upload per caller stem. A part file carries no upload id (so a machine can hold
// at most ONE part at a time — disk is bounded by machines × the 8 MiB cap, never by abandoned
// uploads), and this map is what makes a stale upload id a refusal instead of a silent interleave. It
// is IN MEMORY ONLY: after a CTM restart the map is empty, so a chunk that continues an interrupted
// upload is refused `upload_not_found` and the daily refresh simply retries its whole list next run.
const SESSION_INDEX_ACTIVE_UPLOADS = new Map();
// The client's own bounds: one chunk is a bounded round trip, so it never inherits a whole list's
// budget, and the whole `put` is bounded so a pathological target becomes one named refusal.
const SESSION_INDEX_CHUNK_DEADLINE_MS = 30 * 1000;
const SESSION_INDEX_TRANSFER_DEADLINE_MS = 300 * 1000;
const SESSION_INDEX_CALL_PATH = '/api/hub-bridge/call';
const SESSION_INDEX_DEFAULT_CTM_PORT = '3456';

/** A refusal as the lane speaks it: the code rides the error (lib/hub-bridge.js maps it by name). */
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

/** `$XDG_CONFIG_HOME`, else `<home>/.config` — the config home tools/audit/refresh-session-index.js uses. */
function defaultConfigHome(env = process.env, homeDir = os.homedir()) {
  return env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim() !== '' ? env.XDG_CONFIG_HOME : path.join(homeDir, '.config');
}

/** The op's dependencies, every one injectable (a test never touches a real config home or clock). */
function sessionIndexDeps(deps = {}) {
  const d = deps && typeof deps === 'object' ? deps : {};
  return {
    // The config home is read at CALL time, so a test (or a dev instance) can point it at a fixture.
    configHome: typeof d.configHome === 'function' ? d.configHome : () => defaultConfigHome(),
    now: typeof d.now === 'function' ? d.now : Date.now,
  };
}

/** The gate directory and its three names for a resolved config home. */
function sessionIndexDirs(configHome) {
  const gate = path.join(String(configHome), ...SESSION_INDEX_GATE_PATH);
  return {
    gate,
    inbox: path.join(gate, SESSION_INDEX_INBOX_DIR),
    outbox: path.join(gate, SESSION_INDEX_OUTBOX_DIR),
  };
}

/**
 * The file name a caller's list is written under, derived from the identity the LANE
 * authenticated. Nothing the caller sends takes part in it.
 */
function derivedIndexStem(machineInstanceId) {
  const raw = String(machineInstanceId == null ? '' : machineInstanceId);
  // An EMPTY id leaves nothing to name a file with: refused, never written as an empty or dot name. (An
  // id made only of stripped characters is not refused — it is digested — and no separator, dot or `..`
  // can survive the strip below, so `path.join(inbox, stem + '.json')` can never leave `inbox`.)
  if (!raw) {
    throw _namedError('caller_invalid', 'the caller machine identity has no usable file name');
  }
  const sanitized = raw.replace(SESSION_INDEX_NAME_STRIP_RE, '-');
  // A CLEAN id (only `[A-Za-z0-9-]`, within the cap) is its own name and stays byte-identical;
  // anything else is the sanitized prefix plus a 12-hex digest of the FULL id. Two ids that sanitize
  // alike (`a.b` and `a_b`) therefore name two DIFFERENT files, and a too-long id cannot collide with
  // a different id that happens to share its first 64 characters.
  if (sanitized === raw && raw.length <= SESSION_INDEX_NAME_MAX_CHARS) return raw;
  const prefix = sanitized.slice(0, SESSION_INDEX_NAME_PREFIX_MAX_CHARS);
  const digest = _sha256Hex(Buffer.from(raw, 'utf8')).slice(0, SESSION_INDEX_NAME_DIGEST_CHARS);
  return `${prefix}-${digest}`;
}

/** The derived inbox file name (`<stem>.json`) for a caller's list. */
function derivedIndexName(machineInstanceId) {
  return `${derivedIndexStem(machineInstanceId)}.json`;
}

/** The ONE part file for a caller's stem (no upload id in the name), so an abandoned upload can
 * never accumulate a second file and a caller can only ever abort or complete its OWN upload. */
function partPathFor(inboxDir, machineInstanceId) {
  return path.join(inboxDir, `${SESSION_INDEX_PART_PREFIX}${derivedIndexStem(machineInstanceId)}${SESSION_INDEX_PART_SUFFIX}`);
}

/** The upload id, validated (32 lower-case hex, the shape lib/hub-bridge-put-op.js accepts). */
function uploadIdOf(value) {
  const text = typeof value === 'string' ? value : '';
  if (!SESSION_INDEX_UPLOAD_ID_RE.test(text)) {
    throw _namedError('upload_invalid', 'uploadId must be 32 lower-case hex characters');
  }
  return text;
}

/** The upload id, when the caller's args carry one. */
function uploadIdArg(args) {
  return uploadIdOf(args.uploadId);
}

/** A non-negative integer argument, or `code`. */
function intArg(value, code, label) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) {
    throw _namedError(code, `${label} must be a non-negative integer`);
  }
  return number;
}

/** An ISO-8601 UTC timestamp (`YYYY-MM-DDTHH:MM:SSZ`): exactly the spelling tools/audit/session-index-parts.js#isoUtc produces. */
function isSecondPrecisionIsoUtc(value) {
  if (typeof value !== 'string' || !SESSION_INDEX_TIME_RE.test(value)) return false;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return false;
  // The round trip rejects a calendar-invalid spelling (e.g. `YYYY-02-30T…`) the regex alone would admit.
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z') === value;
}

/**
 * The whole `put` document, validated. Every message is VALUE-FREE (never a hash, never a label,
 * never a byte of the document) — this runs on a caller's payload and its text reaches the caller.
 *
 * @returns {object} the parsed document
 */
function validateIndexDocument(buffer) {
  if (buffer.length > SESSION_INDEX_MAX_BYTES) {
    throw _namedError('too_large', `the index is ${buffer.length} bytes, over the ${SESSION_INDEX_MAX_BYTES}-byte cap`);
  }
  let doc = null;
  try {
    doc = JSON.parse(buffer.toString('utf8'));
  } catch {
    throw _namedError('index_invalid', 'the index is not valid JSON');
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw _namedError('index_invalid', 'the index is not a JSON object');
  }
  const keys = Object.keys(doc).sort();
  if (keys.length !== SESSION_INDEX_KEYS.length || keys.some((key, index) => key !== SESSION_INDEX_KEYS[index])) {
    throw _namedError('index_invalid', `the index must carry exactly these top-level keys: ${SESSION_INDEX_KEYS.join(', ')}`);
  }
  if (doc.schema !== SESSION_INDEX_SCHEMA) {
    throw _namedError('schema_invalid', `schema must be ${SESSION_INDEX_SCHEMA}`);
  }
  if (doc.prefixLength !== SESSION_INDEX_PREFIX_LENGTH) {
    throw _namedError('prefix_invalid', `prefixLength must be ${SESSION_INDEX_PREFIX_LENGTH}`);
  }
  for (const field of ['hashes', 'fullHashes']) {
    const list = doc[field];
    if (!Array.isArray(list)) throw _namedError('index_invalid', `${field} must be an array`);
    for (const value of list) {
      if (typeof value !== 'string' || !SESSION_INDEX_HASH_RE.test(value)) {
        throw _namedError('hash_invalid', `${field} must hold lowercase 64-hex strings only`);
      }
    }
  }
  if (!Array.isArray(doc.parts) || doc.parts.length !== 1) {
    throw _namedError('parts_invalid', 'parts must be an array of exactly one {label, refreshedAt}');
  }
  const part = doc.parts[0];
  if (!part || typeof part !== 'object' || Array.isArray(part)) {
    throw _namedError('parts_invalid', 'parts[0] must be a {label, refreshedAt} object');
  }
  const partKeys = Object.keys(part).sort();
  if (partKeys.length !== SESSION_INDEX_PART_KEYS.length || partKeys.some((key, index) => key !== SESSION_INDEX_PART_KEYS[index])) {
    throw _namedError('parts_invalid', `parts[0] must carry exactly these keys: ${SESSION_INDEX_PART_KEYS.join(', ')}`);
  }
  if (typeof part.label !== 'string' || !SESSION_INDEX_LABEL_RE.test(part.label) || part.label === SESSION_INDEX_LEGACY_LABEL) {
    throw _namedError('parts_invalid', 'parts[0].label is not a valid part label '
      + '(lower-case letters, digits and dashes, at most 41 characters)');
  }
  if (!isSecondPrecisionIsoUtc(part.refreshedAt)) {
    throw _namedError('parts_invalid', 'parts[0].refreshedAt is not an ISO-8601 UTC timestamp at second precision');
  }
  return doc;
}

/**
 * A path the op is about to create or write INTO must be a REAL directory — never a symlink (or
 * a file) another local process planted at it. A missing path is fine (the seam creates it below).
 */
async function assertRealDir(dir, label) {
  let stat = null;
  try {
    stat = await fsp.lstat(dir);
  } catch (error) {
    if (_isEnoent(error)) return;
    throw _namedError('write_failed', `cannot inspect the ${label}: ${String((error && error.code) || error)}`);
  }
  if (!stat.isDirectory()) {
    throw _namedError('write_failed', `the ${label} is not a directory; refusing to write through it`);
  }
}

/** The inbox directory, created 0700 through the platform seam. */
async function ensureInbox(dir) {
  await assertRealDir(dir.gate, 'company-gate directory');
  await assertRealDir(dir.inbox, 'company-gate inbox');
  try {
    await ensurePrivateRoot(dir.inbox);
  } catch (error) {
    throw _namedError('write_failed', `cannot prepare the company-gate inbox: ${String((error && error.code) || error)}`);
  }
}

/** A file's stat, or null when there is nothing at that path (never a partial record). */
async function statOrNull(file) {
  try {
    return await fsp.lstat(file);
  } catch (error) {
    if (_isEnoent(error)) return null;
    throw error;
  }
}

async function unlinkQuietly(file) {
  try {
    await fsp.unlink(file);
    return true;
  } catch {
    // REPORT via the returned flag: a part file that is already gone (or could not be removed) is
    // housekeeping — the next upload of this machine writes its own part under a fresh upload id.
    return false;
  }
}

/** One chunk of a `put` — appended to the caller's own part file. */
async function chunkStage(args, ctx, d) {
  const dir = sessionIndexDirs(d.configHome());
  const name = derivedIndexName(ctx.machineInstanceId);
  const uploadId = uploadIdArg(args);
  const raw = Buffer.from(typeof args.data === 'string' ? args.data : '', 'base64');
  const expected = _digest(args.chunkSha256);
  if (_sha256Hex(raw) !== expected) {
    throw _namedError('chunk_sha256_mismatch', `chunk for ${name} does not match its chunkSha256`);
  }
  const offset = intArg(args.offset, 'offset_invalid', 'offset');
  if (offset + raw.length > SESSION_INDEX_MAX_BYTES) {
    throw _namedError('too_large', `the index would exceed the ${SESSION_INDEX_MAX_BYTES}-byte cap`);
  }
  await ensureInbox(dir);
  const stem = derivedIndexStem(ctx.machineInstanceId);
  const partPath = partPathFor(dir.inbox, ctx.machineInstanceId);
  let handle = null;
  try {
    if (offset === 0) {
      // ONE part per stem — an offset-0 chunk O_TRUNCs whatever was there before, so a fresh
      // uploadId REPLACES an abandoned upload rather than leaving a second file behind. No readdir, no
      // sweep, and the map records which upload now owns the stem.
      handle = await fsp.open(partPath, 'w', SESSION_INDEX_FILE_MODE);
      SESSION_INDEX_ACTIVE_UPLOADS.set(stem, uploadId);
    } else {
      // A continuation must be the upload the stem is currently holding — a stale uploadId (or one
      // from before a restart, when the map is empty) is refused, never interleaved.
      if (SESSION_INDEX_ACTIVE_UPLOADS.get(stem) !== uploadId) {
        throw _namedError('upload_not_found', `upload ${uploadId} is not the active upload for this machine`);
      }
      try {
        handle = await fsp.open(partPath, 'r+');
      } catch (error) {
        if (_isEnoent(error)) {
          throw _namedError('upload_not_found', `no part file for upload ${uploadId} at offset ${offset}`);
        }
        throw error;
      }
      // A gapped chunk is a refusal, never an interleaved write.
      const onDisk = await handle.stat();
      if (Number(onDisk.size) !== offset) {
        throw _namedError('offset_invalid', `the part file holds ${Number(onDisk.size)} bytes, not the ${offset} this chunk continues`);
      }
    }
    if (raw.length) await handle.write(raw, 0, raw.length, offset);
    const stat = await handle.stat();
    return { ok: true, op_version: SESSION_INDEX_OP_VERSION, action: 'put', stage: 'chunk', name, received: Number(stat.size) || 0 };
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // expected: the handle is released with the process; a close fault must not fail a chunk.
      }
    }
  }
}

/** The commit — the on-disk size, the document validation, then one atomic 0600 write. */
async function commitStage(args, ctx, d) {
  const dir = sessionIndexDirs(d.configHome());
  const name = derivedIndexName(ctx.machineInstanceId);
  const uploadId = uploadIdArg(args);
  const size = intArg(args.size, 'size_invalid', 'size');
  if (size > SESSION_INDEX_MAX_BYTES) {
    throw _namedError('too_large', `the index is ${size} bytes, over the ${SESSION_INDEX_MAX_BYTES}-byte cap`);
  }
  const stem = derivedIndexStem(ctx.machineInstanceId);
  // Only the upload the stem is currently holding may commit; a stale id (or an empty map after a
  // restart) is `upload_not_found`, and the daily refresh retries the whole list next run.
  if (SESSION_INDEX_ACTIVE_UPLOADS.get(stem) !== uploadId) {
    throw _namedError('upload_not_found', `upload ${uploadId} is not the active upload for this machine`);
  }
  await ensureInbox(dir);
  const partPath = partPathFor(dir.inbox, ctx.machineInstanceId);
  const finalPath = path.join(dir.inbox, name);
  let stat = await statOrNull(partPath);
  if (!stat) {
    // An EMPTY part (the caller staged no chunk) is still a commit of zero bytes — created here so the
    // document validation below refuses it on its merits rather than on a missing file.
    if (size !== 0) {
      SESSION_INDEX_ACTIVE_UPLOADS.delete(stem);
      throw _namedError('upload_not_found', `no part file for upload ${uploadId}`);
    }
    const empty = await fsp.open(partPath, 'w', SESSION_INDEX_FILE_MODE);
    await empty.close();
    stat = await statOrNull(partPath);
  }
  // (no whole-document hash arg): the bytes below were each verified against their own
  // `chunkSha256` and written at an offset that had to equal the on-disk size, so this size check is
  // the whole of what the commit adds — and it is what makes a truncated upload a refusal.
  if (Number(stat.size) !== size) {
    await unlinkQuietly(partPath);
    SESSION_INDEX_ACTIVE_UPLOADS.delete(stem);
    throw _namedError('size_mismatch', `the part file holds ${Number(stat.size)} bytes, not the ${size} the commit claims`);
  }
  const bytes = await fsp.readFile(partPath);
  try {
    // The validation runs on the COMPLETE document, before the destination is touched.
    validateIndexDocument(bytes);
  } catch (error) {
    await unlinkQuietly(partPath);
    SESSION_INDEX_ACTIVE_UPLOADS.delete(stem);
    throw error;
  }
  // Temp file in the same directory, fsync, rename — and 0600 on the way in.
  await writeFileAtomic(finalPath, bytes, { mode: SESSION_INDEX_FILE_MODE });
  await unlinkQuietly(partPath);
  SESSION_INDEX_ACTIVE_UPLOADS.delete(stem);
  return { ok: true, op_version: SESSION_INDEX_OP_VERSION, action: 'put', stage: 'commit', name, bytes: bytes.length };
}

/** The abort — best effort, and it can only ever remove the caller's OWN active part file. */
async function abortStage(args, ctx, d) {
  const dir = sessionIndexDirs(d.configHome());
  const name = derivedIndexName(ctx.machineInstanceId);
  const stem = derivedIndexStem(ctx.machineInstanceId);
  const uploadId = uploadIdArg(args);
  if (SESSION_INDEX_ACTIVE_UPLOADS.get(stem) !== uploadId) {
    throw _namedError('upload_not_found', `upload ${uploadId} is not the active upload for this machine`);
  }
  SESSION_INDEX_ACTIVE_UPLOADS.delete(stem);
  const removed = await unlinkQuietly(partPathFor(dir.inbox, ctx.machineInstanceId));
  return { ok: true, op_version: SESSION_INDEX_OP_VERSION, action: 'put', stage: 'abort', name, removed };
}

/**
 * `get_union`: the bytes of `<outbox>/union.json` and NOTHING else. A missing file is the typed
 * `not_found` — never another file, and never a silent empty answer. No args field names a path, so
 * the read cannot be steered; `offset`/`length` only ever slide WITHIN the one file, because a union
 * larger than the lane's 1 MiB result cap is read in bounded calls rather than truncated.
 */
async function readUnion(args, d) {
  const dir = sessionIndexDirs(d.configHome());
  const file = path.join(dir.outbox, SESSION_INDEX_UNION_FILE);
  const stat = await statOrNull(file);
  if (!stat || !stat.isFile()) {
    throw _namedError('not_found', 'this machine has no outbox/union.json');
  }
  const total = Number(stat.size);
  const offset = args.offset === undefined ? 0 : intArg(args.offset, 'offset_invalid', 'offset');
  if (offset > total) throw _namedError('offset_invalid', `offset ${offset} is past the end of union.json`);
  const length = args.length === undefined
    ? SESSION_INDEX_READ_CHUNK_BYTES
    : intArg(args.length, 'length_invalid', 'length');
  if (length < 1 || length > SESSION_INDEX_READ_CHUNK_BYTES) {
    throw _namedError('length_invalid', `length must be 1..${SESSION_INDEX_READ_CHUNK_BYTES}`);
  }
  const end = Math.min(total, offset + length);
  const bytes = Buffer.alloc(end - offset);
  if (bytes.length) {
    const handle = await fsp.open(file, 'r');
    try {
      await handle.read(bytes, 0, bytes.length, offset);
    } finally {
      try {
        await handle.close();
      } catch {
        // expected: the handle is released with the process; a close fault must not fail a read.
      }
    }
  }
  return {
    ok: true,
    op_version: SESSION_INDEX_OP_VERSION,
    action: 'get_union',
    offset,
    bytes: bytes.length,
    total,
    eof: end >= total,
    data: bytes.toString('base64'),
  };
}

/**
 * The op body. `callCtx.machineInstanceId` is the VERIFIED caller (the link identity on the hub lane,
 * the peer bearer's actor on the relay route), never an args field — and it is required for BOTH
 * actions: an unpaired or identity-less caller is refused `caller_invalid`.
 *
 * @param {{action: string, stage?: string, uploadId?: string, offset?: number, length?: number,
 *   data?: string, chunkSha256?: string, size?: number, sha256?: string}} rawArgs
 * @param {{machineInstanceId?: string}} callCtx
 * @param {object} [deps]
 */
async function runSessionIndexOp(rawArgs, callCtx = {}, deps = {}) {
  const d = sessionIndexDeps(deps);
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
  const ctx = callCtx && typeof callCtx === 'object' ? callCtx : {};
  const machineInstanceId = String(ctx.machineInstanceId || '');
  if (!machineInstanceId) {
    throw _namedError('caller_invalid', 'session_index.transfer requires an authenticated caller machine identity');
  }
  const action = typeof args.action === 'string' ? args.action : '';
  if (!SESSION_INDEX_ACTIONS.includes(action)) {
    throw _namedError('action_invalid', `action must be one of ${SESSION_INDEX_ACTIONS.join(', ')}`);
  }
  if (action === 'get_union') return readUnion(args, d);
  const stage = typeof args.stage === 'string' ? args.stage : '';
  if (!SESSION_INDEX_PUT_STAGES.includes(stage)) {
    throw _namedError('stage_invalid', `stage must be one of ${SESSION_INDEX_PUT_STAGES.join(', ')}`);
  }
  if (stage === 'chunk') return chunkStage(args, { machineInstanceId }, d);
  if (stage === 'commit') return commitStage(args, { machineInstanceId }, d);
  return abortStage(args, { machineInstanceId }, d);
}

/**
 * Register `session_index.transfer` (tier `none`, machine-scoped) on a hub bridge.
 *
 * Registered from lib/hub-bridge-ops.js `registerHostOps` — the fs/landing ops' own composition site;
 * its relay form `relay.session_index.transfer` sits in lib/hub-bridge-relay-ops.js `registerRelayOps`,
 * and the name is in lib/hub-bridge.js's `RELAYABLE_OPS` + `MACHINE_SCOPED_RELAY_OPS`.
 */
function registerSessionIndexOps(hubBridge, deps = {}) {
  if (!hubBridge || typeof hubBridge.registerOp !== 'function') {
    throw new TypeError('registerSessionIndexOps: hubBridge.registerOp must be a function');
  }
  hubBridge.registerOp(SESSION_INDEX_OP, {
    // Membership authorizes the call; this handler then decides for itself, and no grant row exists.
    tier: 'none',
    // The caller is a session-less process: identity is the link's machine id, and there is no
    // caller session to prove. Both names this op is reachable under carry the flag.
    machineScoped: true,
    run: (args, callCtx) => runSessionIndexOp(args, callCtx, deps),
    /**
     * A `chunk` stage's args carry the list itself (base64) and its chunk hash, so NO chunk row is
     * written — success or failure (a stricter rule than fs.put's "successful chunks only"). The
     * commit, abort and `get_union` rows carry the action, the stage and the byte count, and no content
     * and no hash, so they are written. Nothing this op audits can ever hold a byte of the list.
     */
    audit: (args) => (args && typeof args === 'object' ? args.stage !== 'chunk' : true),
  });
  return hubBridge;
}

// =============================================================================================
// The caller side: a SESSION-LESS client for the loopback hub-bridge call route.
//
// The daily refresh runs from launchd/systemd on machines where no CTM session exists, so this client
// sends `callerSessionId: ''` — it never READS `CTM_SESSION_ID` (or any environment variable but the
// base-URL/port overrides below), which is what makes `session_index.transfer`'s machine-scoped
// exemption the thing that makes this call possible at all. It is exported here, from the op module,
// so tools/audit's refresh script can `require` it (the lead wires that script after this lands).
// =============================================================================================

/** The local CTM base URL: an explicit override, else loopback on this CTM's port. */
function resolveSessionIndexBaseUrl(env = process.env) {
  const explicit = env.CTM_SESSION_MEMORY_API_BASE_URL || env.CTM_API_BASE_URL || env.CTM_BASE_URL;
  if (explicit && String(explicit).trim() !== '') return String(explicit).trim().replace(/\/+$/, '');
  const port = env.CTM_PORT || env.DEV_CTM_PORT || SESSION_INDEX_DEFAULT_CTM_PORT;
  return `http://127.0.0.1:${port}`;
}

/**
 * The session-less client. `machine` names the TARGET pool member (an instance id or a display name);
 * a failure is thrown as ONE error carrying the lane's own code (never a silent `{}`).
 *
 * @param {{machine?: string, baseUrl?: string, fetchImpl?: Function, chunkBytes?: number,
 *   deadlineMs?: number, env?: object}} [deps]
 * @returns {{ putBytes: Function, putFile: Function, getUnion: Function }}
 */
function createSessionIndexClient(deps = {}) {
  const d = deps && typeof deps === 'object' ? deps : {};
  const machine = String(d.machine == null ? '' : d.machine).trim();
  if (!machine) {
    throw _namedError('machine_required', 'the session-index client needs the target pool machine (an instance id or a display name)');
  }
  const baseUrl = String(d.baseUrl || resolveSessionIndexBaseUrl(d.env || process.env)).replace(/\/+$/, '');
  const doFetch = typeof d.fetchImpl === 'function' ? d.fetchImpl : meshFetch;
  const chunkBytes = Number.isInteger(d.chunkBytes) && d.chunkBytes > 0 ? d.chunkBytes : SESSION_INDEX_CHUNK_BYTES;
  const budgetMs = Number.isInteger(d.deadlineMs) && d.deadlineMs > 0 ? d.deadlineMs : SESSION_INDEX_TRANSFER_DEADLINE_MS;

  /** ONE call of the ONE op this client sends — with NO caller session, by construction. */
  async function callOp(args, timeoutMs, meta) {
    let body = null;
    try {
      const response = await doFetch(`${baseUrl}${SESSION_INDEX_CALL_PATH}`, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          callerSessionId: '',
          op: SESSION_INDEX_OP,
          args,
          machine,
          deadlineMs: Math.max(1, Number(timeoutMs) || SESSION_INDEX_CHUNK_DEADLINE_MS),
        }),
      });
      const text = await response.text();
      body = text ? JSON.parse(text) : {};
    } catch (error) {
      throw _namedError('hub_unreachable', `${meta}: the local CTM could not be reached (${String((error && error.message) || error)})`);
    }
    if (!body || typeof body !== 'object' || typeof body.ok !== 'boolean') {
      throw _namedError('hub_unreachable', `${meta}: the local CTM answered an unexpected body`);
    }
    if (body.ok !== true) {
      const error = body.error && typeof body.error === 'object' ? body.error : {};
      throw _namedError(String(error.code || 'hub_unreachable'), `${meta}: ${String(error.message || error.code || 'refused')}`);
    }
    return body.result && typeof body.result === 'object' ? body.result : {};
  }

  async function putBytes(bytes) {
    if (!Buffer.isBuffer(bytes)) throw _namedError('index_invalid', 'putBytes needs a Buffer');
    if (bytes.length > SESSION_INDEX_MAX_BYTES) {
      throw _namedError('too_large', `the index is ${bytes.length} bytes, over the ${SESSION_INDEX_MAX_BYTES}-byte cap`);
    }
    const uploadId = crypto.randomBytes(16).toString('hex');
    const started = Date.now();
    const remaining = () => budgetMs - (Date.now() - started);
    let inFlight = true;
    try {
      for (let offset = 0; offset < bytes.length || offset === 0; offset += chunkBytes) {
        const slice = bytes.subarray(offset, Math.min(bytes.length, offset + chunkBytes));
        await callOp({
          action: 'put', stage: 'chunk', uploadId, offset, data: slice.toString('base64'), chunkSha256: _sha256Hex(slice),
        }, Math.min(SESSION_INDEX_CHUNK_DEADLINE_MS, Math.max(1, remaining())), `chunk ${offset}`);
        if (slice.length === 0) break;
      }
      const committed = await callOp({
        action: 'put', stage: 'commit', uploadId, size: bytes.length,
      }, Math.min(SESSION_INDEX_CHUNK_DEADLINE_MS, Math.max(1, remaining())), 'commit');
      inFlight = false;
      return { ok: true, name: String(committed.name || ''), bytes: bytes.length };
    } catch (error) {
      /* RETHROW the refusal, after the one best-effort abort this stage owes. */
      if (inFlight) {
        try {
          await callOp({ action: 'put', stage: 'abort', uploadId }, SESSION_INDEX_CHUNK_DEADLINE_MS, 'abort');
        } catch {
          /* expected: the abort is housekeeping — the part may not exist, and the caller must see the
             ORIGINAL refusal below, never the abort's own fault. */
        }
      }
      throw error;
    }
  }

  return {
    /** Read `file` and send it as the caller's own list. */
    async putFile({ file } = {}) {
      const source = String(file == null ? '' : file);
      if (!source) throw _namedError('file_required', 'putFile needs the local index file path');
      let bytes = null;
      try {
        bytes = await fsp.readFile(source);
      } catch (error) {
        throw _namedError('file_unreadable', `cannot read ${source} (${String((error && error.code) || error)})`);
      }
      return putBytes(bytes);
    },
    putBytes,
    /** The target's union.json, reassembled from its bounded reads. */
    async getUnion() {
      const chunks = [];
      let offset = 0;
      let total = 0;
      for (;;) {
        const reply = await callOp({ action: 'get_union', offset, length: SESSION_INDEX_READ_CHUNK_BYTES }, SESSION_INDEX_CHUNK_DEADLINE_MS, `get_union ${offset}`);
        const slice = Buffer.from(typeof reply.data === 'string' ? reply.data : '', 'base64');
        chunks.push(slice);
        total = Number.isInteger(reply.total) ? reply.total : offset + slice.length;
        offset += slice.length;
        if (reply.eof === true || slice.length === 0) break;
      }
      const bytes = Buffer.concat(chunks);
      return { ok: true, bytes: bytes.length, total, data: bytes };
    },
  };
}

module.exports = {
  SESSION_INDEX_OP,
  SESSION_INDEX_OP_VERSION,
  SESSION_INDEX_ACTIONS,
  SESSION_INDEX_PUT_STAGES,
  SESSION_INDEX_MAX_BYTES,
  SESSION_INDEX_CHUNK_BYTES,
  SESSION_INDEX_READ_CHUNK_BYTES,
  SESSION_INDEX_SCHEMA,
  SESSION_INDEX_PREFIX_LENGTH,
  SESSION_INDEX_KEYS,
  SESSION_INDEX_LABEL_RE,
  SESSION_INDEX_LEGACY_LABEL,
  SESSION_INDEX_GATE_PATH,
  SESSION_INDEX_INBOX_DIR,
  SESSION_INDEX_OUTBOX_DIR,
  SESSION_INDEX_UNION_FILE,
  SESSION_INDEX_CALL_PATH,
  SESSION_INDEX_CHUNK_DEADLINE_MS,
  SESSION_INDEX_TRANSFER_DEADLINE_MS,
  defaultConfigHome,
  sessionIndexDirs,
  derivedIndexStem,
  derivedIndexName,
  isSecondPrecisionIsoUtc,
  validateIndexDocument,
  runSessionIndexOp,
  registerSessionIndexOps,
  resolveSessionIndexBaseUrl,
  createSessionIndexClient,
};
