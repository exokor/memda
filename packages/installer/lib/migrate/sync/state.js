'use strict';

// The `--sync` verb's durable state, its run lock and its target-ahead record, all under the stage dir.
//
//   <stage>/state.json         schema 1: { schema, baseId, runs, dbs, files, pinnedCommit, at }
//   <stage>/target-ahead.json  schema 1: { schema, dbs, lastRun, at } -- a FAILED run's residue (side file)
//   <stage>/sync.lock          O_EXCL + the holder's pid, so two sync runs cannot interleave
//
// state.json is written by fsync + rename ONLY after a run fully succeeds, so a crashed run leaves the
// previous state exactly as it was. `dbs[file] = { schemaSig, baseSnap }` names the base
// snapshot (a path relative to the stage's `base/` dir) each database was diffed against; `files` is the
// File state (`syncFiles` `state`), the `prev` the next run diffs against; `baseId` is the id of
// the base the next run must diff against.
//
// The file is written LINE BY LINE (both writer and reader), so its size scales to millions of source
// files: see `STATE_TAIL`/`stateHeader`/`writeStateBody` and `readStateStreamed` below. It is still ONE
// valid JSON object, so an ordinary `JSON.parse` reader (and a state an OLDER migrator wrote, as one
// object) keeps working.
//
// `targetAhead` deliberately lives in its OWN file, never in state.json: a failed run records the
// databases whose target already holds committed deltas there, so state.json stays BYTE-IDENTICAL across a
// failure (its diff-relevant fields -- baseId/runs/dbs/files/pinnedCommit -- never move) and only the side
// file changes. A successful run removes the side file.
//
// The owner-only modes and the one rename are spelled ONCE here (platform-seam-lint patterns 6 and 19):
// every other module in this directory imports PRIVATE_DIR / PRIVATE_FILE / renameAtomic from here rather
// than spelling a raw mode literal or a raw fs rename itself.
//
// Runs beside the rest of lib/migrate/, so it requires only node: builtins.

const fs = require('node:fs');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');

const STATE_SCHEMA = 1;
const LOCK_NAME = 'sync.lock';
const TARGET_AHEAD_NAME = 'target-ahead.json';
// The file step's crash checkpoint, a side file beside state.json. A run killed in the middle of
// its FILE step has written no state.json (that lands only on a clean finish), so without this the next
// run re-copies everything. The file step APPENDS one JSON line per file it has finished writing
// (`{"srcRel":...,"record":{...}}`, `record` being exactly the object `state.files[srcRel]` will hold)
// in fsync'd batches; the next run reads it back and adopts the records it can still trust.
const FILE_CHECKPOINT_NAME = 'files-checkpoint.jsonl';
// The scale fix (a very large source home holds millions of regular files): state.json is written LINE
// BY LINE, the same way files-manifest.js writes its manifest, so neither the writer nor the reader
// ever builds a string proportional to the file count (the old `JSON.stringify(state, null, 2)` -- and
// the read-side `JSON.parse` -- died past buffer.constants.MAX_STRING_LENGTH, ~512 MiB, which millions
// of records exceed):
//
//   {"schema":1,"baseId":...,"runs":...,"dbs":{...},"pinnedCommit":...,"at":...,"files":{"schema":1,
//    "srcRoot":...,"stagedRoot":...,"realTargetRoot":...,"files":{
//   "<srcRel>":{"type":"file","mode":420,...},
//   ...}}}
//
// The document is still a SINGLE valid JSON object with the same fields, so every `JSON.parse` reader
// keeps working; but the innermost per-source-file map (`state.files.files`, one record per carried
// file) is serialized ONE record per line, and read back the same way, last-wins keyed by `srcRel`.
// STATE_TAIL is the constant tail that closes the three open objects (map, files object, state object).
const STATE_TAIL = '\n}}}\n';
// The header line ends with the opening of the innermost map: it is how the reader tells the
// line-oriented layout from a one-JSON-object state an older migrator wrote (`JSON.stringify(state,
// null, 2)`, whose first line is a bare `{`).
const STATE_HEADER_END = '"files":{';
// The bounded chunk the streamed reader parses at a time; memory stays flat however many records the
// state holds.
const STATE_READ_CHUNK = 1 << 20;
// The base directory's own id, written inside `base/` when a run promotes `base.next` onto it. The next
// run reads it and refuses when it disagrees with `state.json`'s `baseId`, so a `state.json` and a base
// directory that did not come from the same run can never be paired silently.
const BASE_ID_NAME = '.base-id';

// The ONE owner-only mode pair for this subtree (platform-seam-lint pattern 6): a private directory and a
// private file. Every writer under lib/migrate/sync/ takes its modes from here.
const PRIVATE_DIR = 0o700, PRIVATE_FILE = 0o600;

// The ONE rename (platform-seam-lint pattern 19): every atomic move in this subtree goes through here, so
// the primitive is named exactly once.
function renameAtomic(from, to, fsImpl = fs) { fsImpl.renameSync(from, to); }

function statePath(stage) {
  return path.join(stage, 'state.json');
}

function lockPath(stage) {
  return path.join(stage, LOCK_NAME);
}

function baseIdPath(stage) {
  return path.join(stage, 'base', BASE_ID_NAME);
}

function targetAheadPath(stage) {
  return path.join(stage, TARGET_AHEAD_NAME);
}

function fileCheckpointPath(stage) {
  return path.join(stage, FILE_CHECKPOINT_NAME);
}

// The node type of an lstat result, the same three-way spelling `files-delta.js` `statType` uses (kept
// local so this module stays free of a files-delta require, which would invert the dependency).
function nodeType(stat) {
  if (stat.isSymbolicLink()) return 'symlink';
  if (stat.isDirectory()) return 'dir';
  if (stat.isFile()) return 'file';
  return 'other';
}

// Append checkpoint records to the JSONL file and fsync: one line per record, `{"srcRel":...,"record":...}`.
// A batch is one write + one fsync, so a reader never sees a half-written batch and an unparseable final
// line can only be the last line of a batch whose process died mid-write (the reader drops it).
function appendFileCheckpoint(file, records, fsImpl = fs) {
  if (!Array.isArray(records) || records.length === 0) return 0;
  fsImpl.mkdirSync(path.dirname(file), { recursive: true, mode: PRIVATE_DIR });
  const fd = fsImpl.openSync(file, 'a', PRIVATE_FILE);
  try {
    let text = '';
    for (const item of records) text += `${JSON.stringify(item)}\n`;
    fsImpl.writeSync(fd, text);
    fsImpl.fsyncSync(fd);
  } finally {
    fsImpl.closeSync(fd);
  }
  return records.length;
}

// Is a checkpoint record still worth trusting? Only when the staged destination it names is still there
// with the record's type (and, for a file, its size): an lstat, cheap even over a large target's ~500k
// files. A record whose staged file is missing or short is DROPPED, so that file is redone. The trust is
// about the staged node's existence/shape ONLY -- `syncFiles`' own `isUnchanged` (ctime/size/ino/mode/
// mtime against the source) still decides whether the record's SOURCE is unchanged.
function checkpointRecordTrusted(record, stagedRoot, fsImpl) {
  if (!stagedRoot) return true;
  let stat;
  try {
    stat = fsImpl.lstatSync(path.join(stagedRoot, ...String(record.dstRel).split('/')));
  } catch {
    return false; // HANDLE: the staged node is gone (or unreadable) -- redo that file
  }
  const type = nodeType(stat);
  if (record.type && type !== record.type) return false;
  if (type === 'file' && Number(stat.size) !== Number(record.size)) return false;
  return true;
}

// Read the checkpoint back: `{ records, torn, invalid, lines }`. `records` maps `srcRel -> record` for
// every line whose staged destination still exists with the recorded type/size. A final line WITHOUT a
// trailing newline that will not parse is a torn write -- counted in `torn`, never trusted. Streamed, so
// it scales to a checkpoint as large as the state it mirrors.
function readFileCheckpoint(file, { stagedRoot = null, fsImpl = fs } = {}) {
  let fd;
  try {
    fd = fsImpl.openSync(file, 'r');
  } catch {
    return { records: {}, torn: 0, invalid: 0, lines: 0 }; // HANDLE: no checkpoint yet is the common case
  }
  const records = {};
  let torn = 0;
  let invalid = 0;
  let lines = 0;
  const decoder = new StringDecoder('utf8');
  const buf = Buffer.allocUnsafe(STATE_READ_CHUNK);
  let carry = '';
  const feed = (line, last) => {
    const trimmed = line.trim();
    if (trimmed === '') return;
    lines += 1;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      if (last) { torn += 1; return; } // HANDLE: a torn last line after a crash -- this record was not written
      invalid += 1; return; // HANDLE: a corrupt line that is not the last is skipped, never trusted
    }
    const srcRel = parsed && parsed.srcRel;
    const record = parsed && parsed.record;
    if (typeof srcRel !== 'string' || !record || typeof record !== 'object' || typeof record.dstRel !== 'string') { invalid += 1; return; }
    if (!checkpointRecordTrusted(record, stagedRoot, fsImpl)) { invalid += 1; return; }
    records[srcRel] = record;
  };
  try {
    for (;;) {
      const read = fsImpl.readSync(fd, buf, 0, buf.length, null);
      if (read <= 0) break;
      carry += decoder.write(buf.subarray(0, read));
      let index;
      while ((index = carry.indexOf('\n')) !== -1) {
        feed(carry.slice(0, index), false);
        carry = carry.slice(index + 1);
      }
    }
    carry += decoder.end();
  } finally {
    fsImpl.closeSync(fd);
  }
  if (carry.length > 0) feed(carry, true);
  return { records, torn, invalid, lines };
}

// A clean run (or a converged pass) has committed a state.json that already holds every checkpoint
// record, so the checkpoint must not outlive it -- otherwise the next run would adopt records from a
// state that is already authoritative.
function clearFileCheckpoint(stage, fsImpl = fs) {
  fsImpl.rmSync(fileCheckpointPath(stage), { force: true });
}

// tmp + fsync + rename: a reader ever sees only a whole file, never a torn one. `body` is the whole
// text, OR a function that writes it to the temp fd (so a state too big to hold as one string can be
// written record by record).
function writeJsonAtomic(file, body, fsImpl = fs) {
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fsImpl.openSync(tmp, 'w', PRIVATE_FILE);
  try {
    if (typeof body === 'function') body(fd);
    else fsImpl.writeSync(fd, body);
    fsImpl.fsyncSync(fd);
  } finally {
    fsImpl.closeSync(fd);
  }
  renameAtomic(tmp, file, fsImpl);
}

// Written by the run that renamed `base.next` onto `base/`; read by the next run and by `--from-staged`.
function writeBaseId(stage, baseId, fsImpl = fs) {
  fsImpl.mkdirSync(path.join(stage, 'base'), { recursive: true, mode: PRIVATE_DIR });
  fsImpl.writeFileSync(baseIdPath(stage), `${baseId}\n`, { mode: PRIVATE_FILE });
  return baseId;
}

// null when there is no base directory id to compare (no base, or one written before this marker existed).
function readBaseId(stage, fsImpl = fs) {
  try {
    return fsImpl.readFileSync(baseIdPath(stage), 'utf8').trim() || null;
  } catch {
    return null; // HANDLE: no base id file reads as "nothing to compare", which the callers treat as a mismatch
  }
}

// The seal the migration reads. `state.json`'s `sealed` block records the pass that last verified the
// CURRENT base (`{ at, baseId }`; run.js `nextState`). This returns `{ ok: true, sealed, baseId }` only
// when the block is present with a readable `at`, and its `baseId` equals the base directory's own id
// (the two must name one base). A seal has no age limit: it stays valid until a later pass replaces it. It must ALSO carry, for every
// database the pass migrated incrementally, an `ok` integrity record for that same base -- a missing,
// failed or stale record refuses with `integrity_missing` / `integrity_failed` / `integrity_stale`.
// Otherwise `{ ok: false, reason }`, which the caller turns into the `stage_not_sealed` refusal --
// counts, ids and timestamps only, never any content.
function sealStatus(stage, { fs: fsImpl = fs } = {}) {
  const state = readState(stage, fsImpl);
  const sealed = state && state.sealed;
  if (!sealed || !sealed.at) return { ok: false, reason: `the stage has no sealed pass in ${stage}/state.json; run \`migrate --sync --stage ${stage}\` to completion first` };
  const at = Date.parse(sealed.at);
  if (!Number.isFinite(at)) return { ok: false, reason: `the stage's sealed record has no readable timestamp (${JSON.stringify(sealed.at)})` };
  const baseId = readBaseId(stage, fsImpl);
  if (!baseId || sealed.baseId !== baseId) {
    return { ok: false, reason: `the stage's sealed baseId ${JSON.stringify(sealed.baseId || null)} does not match the base directory's id ${JSON.stringify(baseId)}; run \`migrate --sync --stage ${stage}\` again` };
  }
  // The seal also gates on the deferred INTEGRITY proof. Every database this stage
  // carries that the sealed pass migrated INCREMENTALLY must have an `ok` integrity record for the SAME
  // base the seal names (a record older than the seal is stale). A database the pass FULL-rendered is
  // exempt: `engine.migrateDb` ran its own whole-database `integrity_check` inside that render
  // (engine.js), which is exactly why no deferred record exists for it. Counts and ids only.
  for (const [file, rec] of Object.entries((state && state.dbs) || {})) {
    if (!rec || rec.mode === 'full') continue; // only a full render (its own whole-database check) is exempt; a record with no mode is not
    if (!rec.integrity) {
      return { ok: false, reason: `integrity_missing: the stage's ${file} has no integrity record for the sealed pass; run \`migrate --sync --stage ${stage}\` to completion so every database is checked` };
    }
    if (rec.integrity.ok !== true) {
      return { ok: false, reason: `integrity_failed: the stage's ${file} failed its integrity check on the sealed pass; fix the staged target, then re-run \`migrate --sync --stage ${stage}\`` };
    }
    if (rec.integrity.baseId !== sealed.baseId) {
      return { ok: false, reason: `integrity_stale: the stage's ${file} integrity record names base ${JSON.stringify(rec.integrity.baseId || null)}, not the sealed base ${JSON.stringify(sealed.baseId)}; run \`migrate --sync --stage ${stage}\` again` };
    }
  }
  return { ok: true, sealed, baseId };
}

function parseState(text, file) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    // REPORT: a corrupt state names itself; reading it as "no base" would silently fall back to a full
    // run, which is safe but hides the corruption the operator should see.
    throw new Error(`${file} is not valid JSON; move it aside only if you know this stage is not a sync stage`);
  }
  if (!data || typeof data !== 'object' || data.schema !== STATE_SCHEMA) {
    throw new Error(`${file} was not written by this migrator (schema ${data && data.schema})`);
  }
  return data;
}

// Is `text` in the line-oriented layout (its first line ends with `"files":{`) rather than the
// one-JSON-object layout an older migrator wrote?
function isLineOriented(text) {
  const end = text.indexOf('\n');
  return (end === -1 ? text : text.slice(0, end)).trimEnd().endsWith(STATE_HEADER_END);
}

function firstLineOf(file, fsImpl) {
  const fd = fsImpl.openSync(file, 'r');
  const buf = Buffer.allocUnsafe(1 << 16);
  try {
    const read = fsImpl.readSync(fd, buf, 0, buf.length, null);
    const text = buf.toString('utf8', 0, Math.max(read, 0));
    const end = text.indexOf('\n');
    return end === -1 ? text : text.slice(0, end);
  } finally {
    fsImpl.closeSync(fd);
  }
}

// The first line of the line-oriented layout: every field of `state` EXCEPT the innermost per-file map
// (`state.files.files`), ending with that map's opening `"files":{`. `files` is moved LAST so its inner
// object's `}` is the serialization's last character, then that `}` is replaced by the map's own `{`.
function stateHeader(state) {
  const top = { ...state };
  delete top.files;
  const filesObj = state.files && typeof state.files === 'object' ? state.files : {};
  const inner = { ...filesObj };
  delete inner.files; // the per-file map itself, re-opened below
  const topText = JSON.stringify(top); // `{...top fields...}`
  const innerText = JSON.stringify(inner); // `{...files-object fields except the map...}`
  const sep = Object.keys(inner).length ? ',' : '';
  // `{...top...,"files":{...inner fields...,"files":{`
  return `${topText.slice(0, -1)},"files":${innerText.slice(0, -1)}${sep}${STATE_HEADER_END}`;
}

// Feed one state line into `state` ({ header }). `last` marks a line with no trailing newline -- the
// ONLY place a torn write can land, so an unparseable one is DROPPED (the record was never written)
// rather than refused. Each record line is `"<srcRel>":<record>`; last-wins, matching the map keying.
function feedStateLine(state, file, line, last) {
  const trimmed = line.trim();
  if (trimmed === '' || trimmed === '}}}') return;
  if (state.header === null) {
    let head;
    try {
      // The header line's three open objects (state, files object, per-file map) close with `}}}`.
      head = JSON.parse(trimmed + '}}}');
    } catch {
      // REPORT: a corrupt state names itself; reading it as "no base" would silently fall back to a full
      // run, which is safe but hides the corruption the operator should see.
      throw new Error(`${file} is not valid JSON; move it aside only if you know this stage is not a sync stage`);
    }
    if (!head || typeof head !== 'object' || head.schema !== STATE_SCHEMA) {
      throw new Error(`${file} was not written by this migrator (schema ${head && head.schema})`);
    }
    state.header = head;
    return;
  }
  const member = trimmed.endsWith(',') ? trimmed.slice(0, -1) : trimmed;
  let pair;
  try {
    pair = JSON.parse(`{${member}}`);
  } catch {
    if (last) return; // HANDLE: a torn last line after a crash -- this record was not written
    throw new Error(`${file} is not valid JSON; move it aside only if you know this stage is not a sync stage`); // REPORT
  }
  const keys = Object.keys(pair);
  if (keys.length !== 1) return;
  if (!state.header.files || typeof state.header.files !== 'object') state.header.files = {};
  if (!state.header.files.files || typeof state.header.files.files !== 'object') state.header.files.files = {};
  state.header.files.files[keys[0]] = pair[keys[0]];
}

// Parse a state in bounded chunks, one line at a time: memory stays flat however many records it holds.
// Only the line-oriented layout reaches here (the caller checks the first line).
function readStateStreamed(file, fsImpl) {
  const state = { header: null };
  const decoder = new StringDecoder('utf8');
  const buf = Buffer.allocUnsafe(STATE_READ_CHUNK);
  const fd = fsImpl.openSync(file, 'r');
  let carry = '';
  try {
    for (;;) {
      const read = fsImpl.readSync(fd, buf, 0, buf.length, null);
      if (read <= 0) break;
      carry += decoder.write(buf.subarray(0, read));
      let index;
      while ((index = carry.indexOf('\n')) !== -1) {
        feedStateLine(state, file, carry.slice(0, index), false);
        carry = carry.slice(index + 1);
      }
    }
    carry += decoder.end();
  } finally {
    fsImpl.closeSync(fd);
  }
  if (carry.length > 0) feedStateLine(state, file, carry, true);
  if (state.header === null) throw new Error(`${file} is not valid JSON; move it aside only if you know this stage is not a sync stage`); // REPORT
  return state.header;
}

// The state and whether its on-disk layout is the line-oriented one (so a reader streams it). null
// `data` when this stage has never completed a run.
function loadState(stage, fsImpl = fs) {
  const file = statePath(stage);
  try {
    fsImpl.statSync(file);
  } catch (error) {
    if (error && error.code === 'ENOENT') return { data: null, canonical: false }; // HANDLE: no state yet -- run 0
    throw error; // RETHROW: EACCES and friends must not read as "no state"
  }
  if (isLineOriented(firstLineOf(file, fsImpl))) {
    return { data: readStateStreamed(file, fsImpl), canonical: true };
  }
  let text;
  try {
    text = fsImpl.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return { data: null, canonical: false }; // HANDLE: no state yet
    throw error; // RETHROW: EACCES and friends must not read as "no state"
  }
  return { data: parseState(text, file), canonical: false };
}

// null when this stage has never completed a run; throws only on a state that exists but is broken.
function readState(stage, fsImpl = fs) {
  return loadState(stage, fsImpl).data;
}

// The state the next run diffs against. Written atomically (tmp + fsync + rename), and only after a
// fully successful run, so a failed run leaves the previous state byte-identical.
function writeState(stage, state, fsImpl = fs) {
  fsImpl.mkdirSync(stage, { recursive: true, mode: PRIVATE_DIR });
  writeJsonAtomic(statePath(stage), (fd) => writeStateBody(state, fd, fsImpl), fsImpl);
  return state;
}

// Serialize a state in the line-oriented layout: the header line, then one `"<srcRel>":<record>` line per
// carried file, then the constant tail. Each record is serialized on its own, so the string handed to fs
// never grows past one record (the whole point of the fix -- see the module header).
function writeStateBody(state, fd, fsImpl) {
  const inner = state.files && typeof state.files === 'object' && state.files.files && typeof state.files.files === 'object'
    ? state.files.files
    : {};
  fsImpl.writeSync(fd, stateHeader(state));
  let first = true;
  for (const rel of Object.keys(inner)) {
    fsImpl.writeSync(fd, `${first ? '\n' : ',\n'}${JSON.stringify(rel)}:${JSON.stringify(inner[rel])}`);
    first = false;
  }
  fsImpl.writeSync(fd, STATE_TAIL);
}

// The residue of a FAILED run: the databases whose staged target already holds committed deltas, so the
// next run re-renders them whole rather than delta-replaying them. Kept out of state.json (see the header).
// null when no failed run left any (the common case); a broken file reads the same as a missing one, whose
// worst case is a full re-render of those databases -- safe.
function readTargetAhead(stage, fsImpl = fs) {
  let data;
  try {
    data = JSON.parse(fsImpl.readFileSync(targetAheadPath(stage), 'utf8'));
  } catch {
    return null; // HANDLE: no side file (or an unreadable one) reads as "nothing ahead"
  }
  if (!data || typeof data !== 'object') return null;
  return { dbs: Array.isArray(data.dbs) ? data.dbs : [], lastRun: data.lastRun || null, at: data.at || null };
}

function writeTargetAhead(stage, { dbs, lastRun, at }, fsImpl = fs) {
  fsImpl.mkdirSync(stage, { recursive: true, mode: PRIVATE_DIR });
  const record = { schema: 1, dbs: dbs || [], lastRun: lastRun || null, at };
  writeJsonAtomic(targetAheadPath(stage), `${JSON.stringify(record, null, 2)}\n`, fsImpl);
  return record;
}

// A successful run has replayed every delta, so the residue is gone.
function clearTargetAhead(stage, fsImpl = fs) {
  fsImpl.rmSync(targetAheadPath(stage), { force: true });
}

function defaultIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error && error.code === 'EPERM') return true; // alive, but owned by another user
    return false; // HANDLE: ESRCH (and anything else) reads as "not there"
  }
}

// O_EXCL lock with the holder's pid. A live holder refuses; a stale one is taken over (recorded).
function acquireSyncLock(stage, { fs: fsImpl = fs, pid = process.pid, isAlive = defaultIsAlive, at = new Date().toISOString() } = {}) {
  fsImpl.mkdirSync(stage, { recursive: true, mode: PRIVATE_DIR });
  const file = lockPath(stage);
  const payload = `${JSON.stringify({ pid, at })}\n`;
  let created = false;
  try {
    const fd = fsImpl.openSync(file, 'wx', PRIVATE_FILE);
    try {
      fsImpl.writeSync(fd, payload);
      fsImpl.fsyncSync(fd);
    } finally {
      fsImpl.closeSync(fd);
    }
    created = true;
  } catch (error) {
    if (!error || error.code !== 'EEXIST') throw error; // RETHROW: a lock we cannot create is not a conflict
  }
  if (created) return { acquired: true, pid, holder: null, tookOver: false };
  let holder = null;
  try {
    holder = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
  } catch {
    holder = null; // HANDLE: an unreadable lock has no live holder to protect
  }
  if (holder && isAlive(holder.pid)) return { acquired: false, pid, holder, tookOver: false };
  fsImpl.writeFileSync(file, payload, { mode: PRIVATE_FILE });
  return { acquired: true, pid, holder, tookOver: true };
}

function releaseSyncLock(stage, fsImpl = fs) {
  fsImpl.rmSync(lockPath(stage), { force: true });
}

// The lock's holder IF the lock names a live process, else null (a stale lock, or none at all). A caller
// that only reads never takes the lock over; `migrate --apply --from-staged` uses this to refuse while a
// sync job is still running.
function readSyncLock(stage, { fs: fsImpl = fs, isAlive = defaultIsAlive } = {}) {
  let holder;
  try {
    holder = JSON.parse(fsImpl.readFileSync(lockPath(stage), 'utf8'));
  } catch {
    return null; // HANDLE: no lock at all, or an unreadable one (acquireSyncLock agrees: no live holder)
  }
  return holder && isAlive(holder.pid) ? holder : null;
}

module.exports = {
  STATE_SCHEMA, LOCK_NAME, TARGET_AHEAD_NAME, BASE_ID_NAME, FILE_CHECKPOINT_NAME, PRIVATE_DIR, PRIVATE_FILE, renameAtomic,
  statePath, lockPath, baseIdPath, targetAheadPath, fileCheckpointPath, readState, writeState, readBaseId, writeBaseId,
  readTargetAhead, writeTargetAhead, clearTargetAhead, acquireSyncLock, releaseSyncLock, readSyncLock, defaultIsAlive,
  appendFileCheckpoint, readFileCheckpoint, clearFileCheckpoint,
  sealStatus,
};
