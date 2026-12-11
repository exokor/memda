'use strict';

// The target-side sha256 manifest of every byte the FILE step carried, and the
// `verify-files` check that reads it back.
//
//   <targetRoot>/migrate/files-manifest.json   schema 1, backup.js's manifest shape, written LINE BY
//   LINE so it scales to millions of entries (a real legacy home holds millions of files):
//     {"schema":1,"at":<at>,"entries":[
//     {"rel":"...","action":"copy","bytes":1,"sha256":"...","mode":420},
//     {"rel":"...","action":"transform","bytes":1,"sha256":"...","mode":420}
//     ]}
//   The document is still a SINGLE valid JSON object with the same fields, so every JSON.parse reader
//   keeps working; but the writer APPENDS only the new entries of each batch and the readers parse it a
//   line at a time, so neither ever builds a string proportional to the entry count (the old code
//   re-serialized the whole manifest every 128 records and hit buffer.constants.MAX_STRING_LENGTH).
//
// `rel` is the target file's path relative to the target ROOT (so an archived set is
// `legacy-archive/<path relative to the legacy home>`); `action` is one of copy / archive / transform:
//   * copy, archive  the sha256 of the SOURCE bytes as read. It is computed in the SAME pass that
//                    writes the target (files.js streams every file through the hash while it copies),
//                    so the source is never read twice (anti-goal: an archive set must not be
//                    hashed twice).
//   * transform      the sha256 of the bytes the transform WROTE, plus `sourceSha256` (the bytes it
//                    READ) and the two things a re-derivation needs: `transform` (the transformer id)
//                    and `src` (the source path relative to the source root). verifyFiles re-runs the
//                    same transformer on the current source bytes and compares the result with the
//                    target, so a transform that silently changed its mind is caught too.
//   * snapshot       a SQLite database the file step wrote with `VACUUM INTO`
//                    (`snapshot: true`). `sha256`/`bytes` are the SNAPSHOT's; `sourceSha256`/
//                    `sourceBytes` record the source main file as read (a live source moves, so it is
//                    never re-hashed); `tables` is the per-table row count. verifyFiles opens the
//                    TARGET read-only and requires integrity `ok` plus those counts, which is what
//                    makes a snapshot entry checkable without a moving source.
//
// The manifest is written INCREMENTALLY, in batches, tmp+fsync+rename each time, so a kill inside
// transform-files leaves everything the run had already recorded (API). A resumed run seeds
// the writer from that file and skips the entries it already recorded -- and whose target still matches
// (same bytes) -- so no file that was recorded done is hashed a second time by the copy pass. The
// entries that were NOT recorded are re-copied, and verify-files then covers the whole set.
//
// Nothing here is a cell value: paths, sizes, modes and digests only. Engine databases are NOT here:
// verify.js stays their independent check (it must not require maps.js or engine.js), and this module
// covers exactly what the FILE step carries.
//
// Published beside the rest of lib/migrate/, so it requires only node: builtins and siblings of the lib
// package (the brand pair among them).

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');

const { applyFiles, accountFiles, actionKind, runTransformer, isVanishedError, ARCHIVE_DIR_NAME } = require('./files');
// The brand pair, so an archived path can be probed under BOTH brand spellings without a hard-coded name
// (see rotatingArchiveSourceRels). `../brand` is a sibling module: the rest of lib/migrate/ requires it too.
const { CURRENT, LEGACY, renameSpelling } = require('../brand');
// The CARRIED-PATH guard: the one check that asks whether the FILE a migrated `path` cell names is
// really there (and whether a carried session-id file name survived). Own module, wired here because
// this is the step that already compares the target against what the file step wrote.
const { checkCarriedPaths, formatCarriedPaths } = require('./carried-paths');
// The codex home (codex-home.js): what this run carries out of `<data dir>/codex`, and the two readings
// its classification rule asks for -- the thread index's old-home path-cell count, and the skills that were
// carried or skipped. Planned with the file step's other carries (planFileCarries); its summary lines are
// formatCodexHome, wired in index-format.js.
const { planCodexHome } = require('./codex-home');
// A snapshot entry is checked by opening the TARGET and proving it is a consistent,
// unchanged database -- integrity `ok` plus the per-table row counts recorded at snapshot time.
const { verifySnapshot, hasSqliteMagic } = require('./nested-sqlite');
const { planPinnedDefaults, applyPinnedDefaults } = require('./pinned-defaults');
const { applyEnvAdoption } = require('./env-adoption');
const { planAgentConfig, agentConfigSummary, applyAgentConfig } = require('./agent-config');
const { writeCleanShutdownMarker, readCleanShutdownMarker } = require('./boot-marker');

const MANIFEST_NAME = 'files-manifest.json';
const RECEIPT_NAME = 'migrated-from.json';
const RECEIPT_SCHEMA = 1;
const MANIFEST_SCHEMA = 1;
const MIGRATE_DIR_NAME = 'migrate';
// The four actions a manifest entry can carry. `archive` is the class: the bytes are copied
// unchanged into <targetRoot>/legacy-archive/, and no restore path in the new install reads them.
// `snapshot` is the class: the entry is a SQLite database the file step wrote with `VACUUM INTO`
// (its `sha256` is the SNAPSHOT's, and `sourceSha256`/`sourceBytes` record the source as read).
const ACTIONS = Object.freeze(['copy', 'archive', 'transform', 'snapshot']);
// How many entries one batch write covers. Large enough that a large archive set does not fsync per
// file, small enough that a kill loses only the tail of the current batch.
const BATCH_SIZE = 128;
const HASH_CHUNK = 1 << 20;
// How many names of tolerable vanished-source entries the verify-files step reports (a count is exact; the
// sample is bounded), matching the run receipt's `files.vanished` sample cap (files.js VANISHED_SAMPLE_MAX).
const VANISHED_SAMPLE_LIMIT = 20;
// The line-oriented layout (see the module header): the header line ends with `[`, one JSON entry per
// line, then the closing `]}`. MANIFEST_TAIL is the constant 4-byte tail the writer truncates before it
// appends the next batch, so the file is a whole, valid manifest after every batch.
const MANIFEST_TAIL = '\n]}\n';
// Files at or below this size are read as one string (a few MB -- bounded); a larger manifest is parsed
// in bounded chunks, so memory never grows with the entry count. buffer.constants.MAX_STRING_LENGTH is
// ~512 MiB on this Node, and the real manifest is ~1.3 GB, hence the chunked path.
const MANIFEST_STRING_LIMIT = 64 * 1024 * 1024;

// The header line of the line-oriented layout, WITHOUT its trailing `[`-newline: `<head>,"entries":[`.
function manifestHeader(at) {
  const head = JSON.stringify({ schema: MANIFEST_SCHEMA, at: at === undefined ? null : at });
  return `${head.slice(0, -1)},"entries":[`;
}

// Is `text` in the line-oriented layout (its first line is the `<head>,"entries":[` header) rather than
// the one-JSON-object layout an older migrator wrote? A whole-object reader can open either; the APPEND
// path needs the line-oriented one.
function isLineOriented(text) {
  const end = text.indexOf('\n');
  return (end === -1 ? text : text.slice(0, end)).trimEnd().endsWith('[');
}

function manifestPath(targetRoot) {
  return path.join(targetRoot, MIGRATE_DIR_NAME, MANIFEST_NAME);
}

function relToPosix(rel) {
  return rel.split(path.sep).join('/');
}

// A file's sha256, read in bounded chunks: a 16 GB sync-join member must not be slurped into memory.
function sha256FileSync(file, fsImpl = fs) {
  const hash = crypto.createHash('sha256');
  const fd = fsImpl.openSync(file, 'r');
  const buf = Buffer.allocUnsafe(HASH_CHUNK);
  try {
    for (;;) {
      const read = fsImpl.readSync(fd, buf, 0, buf.length, null);
      if (read <= 0) break;
      hash.update(buf.subarray(0, read));
    }
  } finally {
    fsImpl.closeSync(fd);
  }
  return hash.digest('hex');
}

// The bytes of one Buffer, hashed. Used by the transform path so the bytes it WROTE can be hashed
// without a second read of anything.
function sha256Of(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

// tmp + fsync + rename: a reader ever sees only a whole manifest, never a torn one (the same rule
// journal.js's writeDurable applies to the journal itself). `body` is the whole text, or a function that
// writes it to the temp fd (so a manifest too big to hold as one string can be written entry by entry).
function writeDurable(file, body, fsImpl) {
  fsImpl.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fsImpl.openSync(tmp, 'w', 0o600);
  try {
    if (typeof body === 'function') body(fd);
    else fsImpl.writeSync(fd, body);
    fsImpl.fsyncSync(fd);
  } finally {
    fsImpl.closeSync(fd);
  }
  fsImpl.renameSync(tmp, file);
}

// Write a whole manifest in the line-oriented layout (the set-aside manifest too, same schema 1 shape).
// tmp + fsync + rename, so a reader ever sees only a whole manifest; the entries are serialized ONE at a
// time, so the string handed to fs never grows past one entry.
function writeManifestFile(file, manifest, fsImpl = fs) {
  const entries = Array.isArray(manifest.entries) ? manifest.entries : [];
  writeDurable(file, (fd) => {
    fsImpl.writeSync(fd, manifestHeader(manifest.at === undefined ? null : manifest.at));
    for (let i = 0; i < entries.length; i += 1) {
      fsImpl.writeSync(fd, `${i === 0 ? '\n' : ',\n'}${JSON.stringify(entries[i])}`);
    }
    fsImpl.writeSync(fd, MANIFEST_TAIL);
  }, fsImpl);
  return manifest;
}

// Append `entries` to an existing line-oriented manifest: truncate the constant `\n]}\n` tail, write the
// new lines, put the tail back, fsync. ONLY the new entries are written -- the earlier ones are never
// re-serialized (the old code rewrote the whole manifest every BATCH_SIZE records, which is quadratic in
// the entry count and dies past ~1.9M entries). `hasEntries` says whether the file already holds an
// entry line, which decides the leading separator.
function appendManifestEntries({ file, entries, fsImpl = fs, hasEntries }) {
  if (!Array.isArray(entries) || entries.length === 0) return;
  const fd = fsImpl.openSync(file, 'r+');
  try {
    const body = fsImpl.fstatSync(fd).size - MANIFEST_TAIL.length;
    fsImpl.ftruncateSync(fd, body);
    let offset = body;
    for (let i = 0; i < entries.length; i += 1) {
      const line = `${i === 0 ? (hasEntries ? ',\n' : '\n') : ',\n'}${JSON.stringify(entries[i])}`;
      fsImpl.writeSync(fd, line, offset, 'utf8');
      offset += Buffer.byteLength(line);
    }
    fsImpl.writeSync(fd, MANIFEST_TAIL, offset, 'utf8');
    fsImpl.fsyncSync(fd);
  } finally {
    fsImpl.closeSync(fd);
  }
}

// Feed one manifest line into `state` ({ header, order, byRel }). `last` marks a line with no trailing
// newline -- the ONLY place a torn write can land, so an unparseable one is DROPPED (the resumed run
// re-copies exactly that entry) rather than refused. `rel` is last-wins, matching the old writer's
// in-place replacement of a re-recorded entry.
function feedManifestLine(state, file, line, last) {
  const trimmed = line.trim();
  if (trimmed === '' || trimmed === ']}') return;
  if (state.header === null) {
    let head;
    try {
      head = JSON.parse(trimmed.endsWith('[') ? `${trimmed}]}` : trimmed);
    } catch {
      throw new Error(`${file} is not valid JSON`); // REPORT
    }
    if (!head || typeof head !== 'object' || head.schema !== MANIFEST_SCHEMA) {
      // REPORT: a manifest that is not ours is the operator's to look at; reading it as "nothing was
      // carried" would turn a missing manifest into a green verify.
      throw new Error(`${file} is not a schema ${MANIFEST_SCHEMA} ${MANIFEST_NAME}; remove it only if you know this target is not a migrate target`);
    }
    state.header = head;
    return;
  }
  let entry;
  try {
    entry = JSON.parse(trimmed.endsWith(',') ? trimmed.slice(0, -1) : trimmed);
  } catch {
    if (last) return; // HANDLE: a torn last line after a crash -- this entry was not recorded
    throw new Error(`${file} is not valid JSON`); // REPORT
  }
  if (entry && typeof entry === 'object' && typeof entry.rel === 'string') {
    if (!state.byRel.has(entry.rel)) state.order.push(entry.rel);
    state.byRel.set(entry.rel, entry);
  }
}

function manifestFromState(file, state) {
  if (state.header === null) throw new Error(`${file} is not valid JSON`); // REPORT
  return {
    schema: MANIFEST_SCHEMA,
    at: state.header.at === undefined ? null : state.header.at,
    entries: state.order.map((rel) => state.byRel.get(rel)),
  };
}

// Parse a manifest in bounded chunks, one line at a time: memory stays flat however many entries it
// holds. Only the line-oriented layout reaches here (the caller checks the first line).
function readManifestStreamed(file, fsImpl) {
  const state = { header: null, order: [], byRel: new Map() };
  const decoder = new StringDecoder('utf8');
  const buf = Buffer.allocUnsafe(HASH_CHUNK);
  const fd = fsImpl.openSync(file, 'r');
  let carry = '';
  try {
    for (;;) {
      const read = fsImpl.readSync(fd, buf, 0, buf.length, null);
      if (read <= 0) break;
      carry += decoder.write(buf.subarray(0, read));
      let index;
      while ((index = carry.indexOf('\n')) !== -1) {
        feedManifestLine(state, file, carry.slice(0, index), false);
        carry = carry.slice(index + 1);
      }
    }
    carry += decoder.end();
  } finally {
    fsImpl.closeSync(fd);
  }
  if (carry.length > 0) feedManifestLine(state, file, carry, true);
  return manifestFromState(file, state);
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

// The manifest and whether its on-disk layout is the line-oriented one (so a writer may append to it).
// null `data` when the target has no manifest yet.
function loadManifest(targetRoot, fsImpl = fs) {
  const file = manifestPath(targetRoot);
  let stat;
  try {
    stat = fsImpl.statSync(file);
  } catch (error) {
    if (error && error.code === 'ENOENT') return { data: null, canonical: false }; // HANDLE: nothing carried yet
    throw error; // RETHROW: EACCES and friends must not read as "nothing was carried"
  }
  if (stat.size > MANIFEST_STRING_LIMIT) {
    if (!firstLineOf(file, fsImpl).trimEnd().endsWith('[')) {
      // A whole-object manifest too large to hold as a string never reaches the append path: read it
      // whole (bounded by what the older code could write) and let the writer rewrite it line-oriented.
      return { data: validateManifest(JSON.parse(fsImpl.readFileSync(file, 'utf8')), file), canonical: false };
    }
    return { data: readManifestStreamed(file, fsImpl), canonical: true };
  }
  let text;
  try {
    text = fsImpl.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return { data: null, canonical: false }; // HANDLE: no manifest yet
    throw error; // RETHROW: EACCES and friends must not read as "nothing was carried"
  }
  const canonical = isLineOriented(text);
  return { data: canonical ? parseManifestLines(text, file) : parseManifestText(text, file), canonical };
}

// Parse a manifest ALREADY IN MEMORY (bounded by MANIFEST_STRING_LIMIT) in the line-oriented layout:
// same line-by-line rules as readManifestStreamed, so last-wins and the torn-tail rule hold either way.
function parseManifestLines(text, file) {
  const state = { header: null, order: [], byRel: new Map() };
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const last = i === lines.length - 1 && !text.endsWith('\n');
    feedManifestLine(state, file, lines[i], last);
  }
  return manifestFromState(file, state);
}

function parseManifestText(text, file) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    // REPORT: a corrupt manifest names itself; reading it as empty would silently drop the whole verify.
    throw new Error(`${file} is not valid JSON`);
  }
  return validateManifest(data, file);
}

function validateManifest(data, file) {
  if (!data || typeof data !== 'object' || data.schema !== MANIFEST_SCHEMA || !Array.isArray(data.entries)) {
    // REPORT: a manifest that is not ours is the operator's to look at; reading it as "nothing was
    // carried" would turn a missing manifest into a green verify.
    throw new Error(`${file} is not a schema ${MANIFEST_SCHEMA} ${MANIFEST_NAME}; remove it only if you know this target is not a migrate target`);
  }
  return data;
}

// null when this target has no manifest yet (nothing carried); throws only on one that is unreadable
// or not ours. Parses in bounded chunks, so a multi-million-entry manifest never becomes one string.
function readManifest(targetRoot, fsImpl = fs) {
  return loadManifest(targetRoot, fsImpl).data;
}

// The manifest of a set of entries, in bytes: used to compare two readings of the SAME tree (the
// rollback's before/after check of a set-aside dir).
function manifestDigest(entries) {
  const hash = crypto.createHash('sha256');
  for (const entry of entries) {
    hash.update(`${entry.rel}\u0000${entry.action || ''}\u0000${entry.bytes}\u0000${entry.sha256}\u0000${entry.mode}\n`);
  }
  return hash.digest('hex');
}

// Do two manifest entries describe the same file state? A field-wise compare, so a re-record that changes
// nothing is recognised cheaply and without the key-order sensitivity a `JSON.stringify` compare would add
// (and without stringifying a 600k-entry manifest's worth of records twice). Values are primitives except a
// snapshot entry's `tables` (the per-table row counts), which is compared by value. An entry that is the
// same OBJECT is the same entry.
function sameEntry(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    const av = a[key];
    const bv = b[key];
    if (av === bv) continue;
    if (typeof av !== 'object' || typeof bv !== 'object' || av === null || bv === null) return false;
    if (JSON.stringify(av) !== JSON.stringify(bv)) return false; // a snapshot entry's `tables`
  }
  return true;
}

/**
 * The incremental writer the file step records into.
 *
 * Seeded from an existing manifest (the resumed case), so a run that was killed inside transform-files
 * keeps what it had already recorded and does not hash those files again.
 *
 * @param {{ targetRoot: string, fs?: object, batchSize?: number }} options
 */
function createManifestWriter({ targetRoot, fs: fsImpl = fs, batchSize = BATCH_SIZE, at = null } = {}) {
  const file = manifestPath(targetRoot);
  const loaded = loadManifest(targetRoot, fsImpl);
  const existing = loaded.data;
  const entries = existing ? existing.entries.map((entry) => ({ ...entry })) : [];
  const byRel = new Map(entries.map((entry, index) => [entry.rel, index]));
  const headerAt = at || (existing && existing.at) || null;
  // A manifest already in the line-oriented layout is APPENDED to, never rewritten: a resumed run never
  // re-serializes the entries it already recorded (the whole point of the fix). A fresh target, or a
  // manifest an older code wrote, is written line-oriented on the first flush.
  let open = Boolean(existing) && loaded.canonical;
  let writtenCount = open ? entries.length : 0;
  const pending = [];
  // A batch that REPLACES an existing `rel` (a re-record: the pinned defaults, an identity re-stamp)
  // cannot be appended line by line without leaving a stale duplicate on disk, so such a batch compacts
  // the file (rewritten entry by entry, bounded memory). Re-records are a handful per run, so the append
  // path stays the common one. The append-only path never duplicates, so the file a `JSON.parse` reader
  // sees holds exactly one entry per `rel` -- the reader's last-wins is then only a safety net.
  let replaces = false;
  const build = () => ({ schema: MANIFEST_SCHEMA, at: headerAt, entries });
  // force writes the file even when this attempt recorded nothing new: after the file step the manifest
  // must exist, so `verify-files` can tell "nothing was carried" from "the manifest is missing".
  const flush = ({ force = false } = {}) => {
    if (pending.length === 0 && !force) return false;
    if (!open || replaces) {
      writeManifestFile(file, build(), fsImpl);
      open = true;
      writtenCount = entries.length;
    } else if (pending.length > 0) {
      appendManifestEntries({ file, entries: pending, fsImpl, hasEntries: writtenCount > 0 });
      writtenCount += pending.length;
    }
    pending.length = 0;
    replaces = false;
    return true;
  };
  return {
    file,
    get(rel) {
      const index = byRel.get(rel);
      return index === undefined ? null : entries[index];
    },
    record(entry) {
      const index = byRel.get(entry.rel);
      if (index === undefined) {
        byRel.set(entry.rel, entries.length);
        entries.push(entry);
      } else if (sameEntry(entries[index], entry)) {
        // An IDENTICAL re-record (a resume that re-walks a file it already recorded, byte for byte: the
        // sync pass replays every carried entry, the pinned defaults re-stamp an unchanged `.env`) changes
        // nothing on disk, so it is neither queued nor counted as a replacement. Without this rule a sync
        // over an unchanged stage would mark a replacement on every replay and compact the whole manifest
        // once per batch (the quadratic stage-crawl this fixes). The stored entry is returned, so a caller
        // sees exactly what the manifest holds.
        return entries[index];
      } else {
        entries[index] = entry;
        replaces = true;
      }
      pending.push(entry);
      // A REAL replacement cannot be APPENDED line by line without leaving a stale duplicate of the old
      // entry on disk, so the next flush must compact the whole file (rewrite it entry by entry). That
      // flush is DEFERRED to the forced/final one: flushing here on every batch would rewrite the whole
      // (a real stage's is large) manifest once per batchSize records -- quadratic in the entry
      // count. The replacement is still written,
      // by the forced or final flush (runFileStep/runSyncFileStep both call flush({ force: true })).
      if (pending.length >= batchSize && !replaces) flush();
      return entry;
    },
    flush,
    entries() {
      return entries;
    },
    count() {
      return entries.length;
    },
  };
}

// The recorded entry for `rel` when the target file is still the one that attempt wrote: it exists, it
// is a regular file, and its size is the size the copy was told to write. A resumed run skips exactly
// these; anything else is re-copied, and verify-files re-hashes the whole set afterwards.
// Re-record ONE target file from disk, after something OTHER than the copy pass wrote it: the pinned
// legacy defaults are appended to the migrated `.env` inside the same step (pinned-defaults.js), so the
// bytes the dotenv transform produced are no longer the bytes on disk. The entry keeps its identity and
// gains `modified` (who wrote it last); verify-files checks such an entry by size and sha256 instead of
// re-deriving it, because the transformer is no longer the whole producer.
//
// A file with no entry at all (a `.env` the pin CREATED, from a legacy home that had none) is not
// recorded: nothing was carried into it from the source.
// `create` records a file that had no entry (an env adoption that created the target `.env`).
function rerecordTargetFile({ manifest, targetRoot, file, fs: fsImpl = fs, modified = null, create = false } = {}) {
  const rel = relToPosix(path.relative(targetRoot, file));
  if (!manifest) return null;
  const existing = manifest.get(rel) || (create ? { rel, action: 'transform' } : null);
  if (!existing) return null;
  const stat = fsImpl.lstatSync(file);
  return manifest.record({ ...existing, bytes: stat.size, sha256: sha256FileSync(file, fsImpl), mode: stat.mode & 0o7777, modified });
}

// Is the SOURCE path a manifest entry records gone now? Resolved under the source root and probed by
// lstat, so a link is never followed out of the tree. A vanished shape (ENOENT, or ENOTDIR for a parent
// that went with it) says "the run never carried this"; ANY other failure is the source being read as
// present, so a missing target stays a genuine mismatch rather than being quietly excused.
function entrySourceVanished(srcRoot, srcRel, fsImpl) {
  const src = path.join(srcRoot, ...String(srcRel).split('/'));
  try {
    fsImpl.lstatSync(src);
    return false; // the source is there: a missing target is a real mismatch
  } catch (error) {
    return isVanishedError(error);
  }
}

// A COPY entry records only its target-relative `rel` (files.js `recordCopy`/`copyEntry`); unlike an
// ARCHIVE (whose rel carries the `legacy-archive/` prefix) or a TRANSFORM/SNAPSHOT entry (which records
// `src`), a copy's rel IS its source rel. These stores ROTATE: the live source unlinks a file and writes
// its successor while the pass runs, so at verify time the entry's target is gone AND so is its source.
// That is the SAME non-event the recorded-`src` rule already tolerates -- no pass carried it, and the next
// catch-up pass carries whatever replaced it -- so a copy entry under one of these prefixes whose
// same-named source has also vanished is dropped (counted `vanished`), never a refusal.
//
// The rule is deliberately a LIST, not "any copy entry whose same-named source is gone": a copy rel may be
// brand-renamed (`childName`: the legacy state dir and its brand name move a DIRECTORY), so a general rule
// would look under the wrong source path and could excuse a genuine loss -- the sync suite's pins that
// a copy entry outside a rotating store (`a/x.jsonl`) keeps the honest mismatch. Each entry is a POSIX
// prefix of `rel` (trailing slash included) with why its store rotates under a live pass.
const ROTATING_COPY_PREFIXES = Object.freeze([
  ['sessions/', 'the home session store: a session file is rewritten and its older sibling unlinked mid-pass'],
  ['data/sessions/', 'the same session store under the data dir'],
  ['data/snapshots/', 'per-session snapshot materializations, rewritten as the session advances'],
  ['data/cpu-profiles/', 'rotating V8 CPU profiles (bounded by maxFiles): the oldest is unlinked as a new one is written'],
  ['data/heap-snapshots/', 'rotating heap snapshots: the oldest is unlinked as a new one is written'],
  ['data/painted-rows/', 'the per-session painted-row store: shards are rolled and the superseded part unlinked'],
  ['data/media-journal/', 'the media store journal: a shard is sealed to a new part and the plain part unlinked'],
  ['data/usage-journals/', 'append-only usage journals, rolled per retention window'],
  ['data/scrollback/', 'terminal scrollback snapshots, sealed and pruned by the running server'],
  ['data/scrollback-archive/', 'archived scrollback shards: the plain `<hour>.rows.jsonl` is sealed to `.gz` and unlinked'],
  ['data/transcript-archive/', 'archived transcript shards, content-addressed and pruned'],
  ['data/worker-reports/', 'worker reports, written per run and pruned past the retention cap'],
  ['data/worker-watch/', 'per-lead runtime wake state, recreated by the running server'],
  ['data/status-background/', 'the live hook-declared background-shell set, leased and re-derived at boot'],
  ['data/native-subagent-clears/', 'the runtime set of cleared native-subagent background shells'],
]);

// An ARCHIVE entry is the other shape that rotates. Its rel is `<legacy-archive>/<...segments>`, and
// files.js's `archiveDst` maps EVERY segment through `maps.mapName`, so a brand-carrying segment is stored
// under the CURRENT brand: the legacy home's daily brain backups (`live-data/backups/<brand>-brain-<date>.db`,
// plus `pre-relabel-backfill-<date>` names) are archived brand-renamed and pruned oldest-first by the live
// source. An archive names no `src`, so the rel is the only clue -- and stripping `legacy-archive/` alone is
// NOT the source path, because the brand moved: a stripped-rel check would look for the current-brand name
// and call a still-present legacy-brand source "gone". Each entry here is a POSIX prefix of the rel AFTER
// `legacy-archive/` (trailing slash included); only an `action === 'archive'` entry with no `src` qualifies.
const ROTATING_ARCHIVE_PREFIXES = Object.freeze([
  ['live-data/backups/', 'the legacy home daily brain backups: a new backup is written and the oldest is unlinked, so the whole set rotates under a live pass'],
]);

// The SOURCE rels a missing target should be judged against, probed in order; an empty list when nothing
// can be inferred. One candidate is the common case: an entry that records `src` (a transform, a sync
// copy/archive/adopt) uses it verbatim, and a COPY entry under a rotating store names none but its rel IS
// its source rel. A brand-renamed ARCHIVE store is the one place TWO candidates are possible.
function vanishedSourceRels(entry) {
  if (!entry || typeof entry !== 'object') return [];
  if (typeof entry.src === 'string' && entry.src) return [entry.src];
  if (typeof entry.rel !== 'string') return [];
  if (entry.action === 'copy') {
    for (const [prefix] of ROTATING_COPY_PREFIXES) {
      if (entry.rel.startsWith(prefix)) return [entry.rel];
    }
    return [];
  }
  if (entry.action === 'archive') return rotatingArchiveSourceRels(entry.rel);
  return [];
}

// Every LEGACY spelling one stored segment may have come from, the stored segment itself first. The
// forward rename (brand.js `renameSpelling`, LEGACY -> CURRENT) is MANY-TO-ONE once the brands differ --
// the hyphenated, underscored, camel and bare lower-case legacy spellings all become the same current
// word -- so ONE reverse pick cannot recover the name on disk (a live daily brain backup in the hyphenated
// spelling, the one brain.js writes, was probed only under the bare spelling and wrongly excused as
// vanished). Each CURRENT spelling present is swapped back to its paired LEGACY spelling, and a
// candidate is kept only when it forward-renames to exactly this segment. In the tools checkout the two
// brands are equal, so this collapses to the segment alone.
function legacySpellingsOf(segment, brand) {
  const out = new Set([segment]);
  brand.current.forEach((current, index) => {
    if (!current || !segment.includes(current)) return;
    const candidate = segment.split(current).join(brand.legacy[index]);
    if (renameSpelling(candidate, brand.legacy, brand.current) === segment) out.add(candidate);
  });
  return [...out];
}

// The source rels a rotating ARCHIVE store's rel resolves to, or an empty list when it does not resolve:
// the rel is stripped of `legacy-archive/`, and only a store named in ROTATING_ARCHIVE_PREFIXES qualifies.
// Every segment is then expanded to EVERY legacy spelling that maps to it (legacySpellingsOf), and every
// combination is probed: the caller excuses a missing target only when ALL of them are gone from the
// source, so a backup that still exists under any legacy spelling is verified, never skipped. Anywhere
// else an archive's rel does not name a source, so its missing target keeps the honest refusal. `brand`
// is injectable only so a test can pin the unequal-brand case in the tools layout as well.
function rotatingArchiveSourceRels(rel, brand = { legacy: LEGACY.spellings, current: CURRENT.spellings }) {
  const archivePrefix = `${ARCHIVE_DIR_NAME}/`;
  if (!rel.startsWith(archivePrefix)) return [];
  const stripped = rel.slice(archivePrefix.length);
  for (const [storePrefix] of ROTATING_ARCHIVE_PREFIXES) {
    if (!stripped.startsWith(storePrefix)) continue;
    let rels = [null];
    for (const segment of stripped.split('/')) {
      const spellings = legacySpellingsOf(segment, brand);
      rels = rels.flatMap((prefix) => spellings.map((s) => (prefix === null ? s : `${prefix}/${s}`)));
    }
    return [...new Set([stripped, ...rels])];
  }
  return [];
}

/**
 * The `verify-files` step's body: re-hash every target file the manifest names.
 *
 * A copy or archive entry must equal its manifest sha256 and size. A transform entry is re-derived by
 * re-running the same transformer on the CURRENT source bytes (through `transform`, the run's own
 * transformer runner -- injected so this module never requires files.js) and must equal the target
 * bytes. A transform entry whose source no longer hashes to the `sourceSha256` the write recorded moved
 * after the transform ran (a live source): it is not re-derived, its recorded target hash and size are
 * checked instead, and it is counted in `sourceChangedSinceTransform`. Any missing, short or different
 * file is a mismatch, named.
 *
 * @param {{ targetRoot: string, srcRoot?: string, manifest: object|null, maps?: object, transform?: function,
 *   fs?: object, onVanished?: function(string): void }} options  `onVanished` (optional) is called with the
 *   `rel` of each entry whose target is missing AND whose recorded source has vanished. It is a SINK, not
 *   part of this function's return shape, so a caller comparing the return value exactly is unaffected; the
 *   verify-files step uses it to report the tolerance as a count rather than a silence.
 * @returns {{ ok: boolean, checked: number, mismatches: string[], sourceChangedSinceTransform: number }}
 */
function verifyFiles({ targetRoot, srcRoot = null, manifest, maps = null, transform = null, fs: fsImpl = fs, onVanished = null } = {}) {
  if (!manifest) {
    return { ok: false, checked: 0, mismatches: [`no ${MANIFEST_NAME} under ${path.join(targetRoot, MIGRATE_DIR_NAME)}: the file step recorded nothing, so nothing can be verified`], sourceChangedSinceTransform: 0 };
  }
  const mismatches = [];
  // How many transform entries the source moved under (a live source rewrote it after the transform ran).
  // Counts only, never names or contents: it is a health signal, not a mismatch.
  let sourceChangedSinceTransform = 0;
  for (const entry of manifest.entries) {
    const file = path.join(targetRoot, ...String(entry.rel).split('/'));
    let stat;
    try {
      stat = fsImpl.lstatSync(file);
    } catch {
      // A target entry whose SOURCE has ALSO vanished (a live source rotates: the scrollback archive
      // seals `<hour>.rows.jsonl` to `.gz` and UNLINKS the plain part, and a brain-backup store unlinks
      // its oldest as it writes a new one) is not a lost file. No pass carried it, and the next catch-up
      // pass carries whatever replaced it, so it is dropped rather than named. The source is read from
      // `entry.src` when the entry records one (a transform entry does, and so does a sync
      // copy/archive/adopt entry), otherwise -- a from-scratch entry, which records none -- by inference:
      // a COPY rel under a store known to rotate is its own source rel (vanishedSourceRels /
      // ROTATING_COPY_PREFIXES), and a brand-renamed ARCHIVE rel resolves to one or two source spellings
      // (ROTATING_ARCHIVE_PREFIXES). An entry that names none and is not such a store keeps the honest
      // mismatch, and a source that is STILL there but whose target is gone is a genuine failure the
      // caller falls through to.
      const vanishedSrcs = vanishedSourceRels(entry);
      if (srcRoot && vanishedSrcs.length && vanishedSrcs.every((srcRel) => entrySourceVanished(srcRoot, srcRel, fsImpl))) {
        if (typeof onVanished === 'function') onVanished(entry.rel);
        continue;
      }
      mismatches.push(`${entry.rel}: missing from the target`);
      continue;
    }
    if (!stat.isFile()) {
      mismatches.push(`${entry.rel}: is not a regular file`);
      continue;
    }
    if (entry.snapshot === true || entry.action === 'snapshot') {
      // A snapshot entry is checked by OPENING the target read-only -- integrity
      // `ok`, plus the per-table row counts the manifest recorded when it was written. It is never
      // re-hashed against the source: the source is a LIVE database whose bytes move under us, so
      // re-hashing it would report a mismatch the migrator itself caused by reading a moving target.
      const outcome = verifySnapshot({ file, tables: entry.tables || null, fs: fsImpl });
      if (!outcome.ok) mismatches.push(outcome.reason);
      continue;
    }
    if (entry.action === 'transform' && !entry.modified) {
      // The re-derivation rule for a transform entry: the transformer that wrote it is still the whole
      // producer, so running it again on the current source bytes must reproduce the target exactly.
      // An entry with `modified` (the pinned defaults appended to `.env` after the transform) has a
      // second writer, so it is verified by its recorded size and sha256 like a copy instead.
      if (!srcRoot || !maps || !entry.src || !entry.transform || typeof transform !== 'function') {
        mismatches.push(`${entry.rel}: the entry does not say how to re-derive it`);
        continue;
      }
      const srcFile = path.join(srcRoot, ...String(entry.src).split('/'));
      let sourceBuffer;
      try {
        // Read as a BUFFER, once: the same bytes feed both the source-changed test below and (decoded)
        // the transformer, so nothing here opens the source twice.
        sourceBuffer = fsImpl.readFileSync(srcFile);
      } catch (error) {
        // A source that VANISHED since the entry was recorded (a live source rotates) cannot be
        // re-derived -- and needs no check: the target holds what an earlier pass copied, and the next
        // catch-up pass carries whatever replaced it. Tolerated, never a mismatch. Any OTHER read
        // failure is the genuine "unreadable source" the line below names.
        if (isVanishedError(error)) continue;
        mismatches.push(`${entry.rel}: the source ${entry.src} is unreadable, so the transform cannot be re-derived`);
        continue;
      }
      if (entry.sourceSha256 && sha256Of(sourceBuffer) !== entry.sourceSha256) {
        // The source moved AFTER this entry's transform ran (the live CTM rewrites recent-sessions-cache.json
        // up to once every 30 s). Re-deriving would compare the entry's OLD target with the NEW source and
        // refuse work the migrator itself never caused, so the recorded target is checked instead -- exactly
        // the copy rule below (size, then sha256). The next catch-up pass re-transforms the newer source, and
        // at the switch CTM is quiesced, so the source cannot move.
        sourceChangedSinceTransform += 1;
        if (stat.size !== entry.bytes) {
          mismatches.push(`${entry.rel}: ${stat.size} byte(s) in the target, the manifest says ${entry.bytes}`);
          continue;
        }
        if (sha256FileSync(file, fsImpl) !== entry.sha256) {
          mismatches.push(`${entry.rel}: sha256 does not match the manifest`);
        }
        continue;
      }
      const sourceText = sourceBuffer.toString('utf8');
      let derived;
      try {
        derived = transform(entry.transform, sourceText, maps).text;
      } catch (error) {
        // HANDLE: an unknown transformer is a manifest problem, reported as a mismatch (never a crash).
        mismatches.push(`${entry.rel}: the transform cannot be re-derived (${error.message})`);
        continue;
      }
      const derivedBuffer = Buffer.from(derived, 'utf8');
      if (derivedBuffer.length !== stat.size || !derivedBuffer.equals(fsImpl.readFileSync(file))) {
        mismatches.push(`${entry.rel}: the re-derived transform differs from the target`);
      }
      continue;
    }
    if (stat.size !== entry.bytes) {
      mismatches.push(`${entry.rel}: ${stat.size} byte(s) in the target, the manifest says ${entry.bytes}`);
      continue;
    }
    if (sha256FileSync(file, fsImpl) !== entry.sha256) {
      mismatches.push(`${entry.rel}: sha256 does not match the manifest`);
    }
  }
  return { ok: mismatches.length === 0, checked: manifest.entries.length, mismatches, sourceChangedSinceTransform };
}

// ---- the carries that ride the file step, and the run's receipt -----------------------------------
//
// Both moved out of index.js (which is at its size cap). They belong here because they are what the file
// step CARRIES beyond the tree itself, and because each one touches the manifest:
//
//   * the pinned legacy defaults are planned read-only here and written into the target
//     `.env` by runFileStep -- which then re-records that entry, because the pin APPENDS to the file the
//     dotenv transform wrote. An unreadable `--legacy-source` is a usage problem (exit 2, nothing
//     written), exactly like a malformed `--path-alias`; anything else degrades to the manifest default
//     and is reported loudly.
//   * the agent's canonical config file is NOT under the legacy HOME -- it lives in the install's own
//     checkout -- so the file walk cannot see it and it needs its own reader. A missing tree, a missing
//     file or unparseable JSON is a loud note on the run, never a refusal.
//
// The receipt (`<target>/migrated-from.json`) is the run's own record of what it carried, written only on
// a complete success, beside the manifest that proves it.
function planFileCarries({ options, fromDataDir, toDataDir, targetRoot, sourceRoot, fromHome, maps, brand, hostMaps, dryRun, result, fs: fsImpl = fs }) {
  // The codex home (codex-home.js, design rule): planned with the file step's other carries, because
  // this is the step that already reads the source for the run's own reports. Read-only, counts and
  // directory names only, through a private staged copy of the thread index (never in place). A run on
  // an install whose Codex home is outside its data dir (a production `~/.codex`) reports nothing.
  if (result) result.codexHome = planCodexHome({ sourceRoot, fromDataDir, brand, fs: fsImpl, stagingDir: null });
  const pinPlan = planPinnedDefaults({ fromDataDir, toDataDir, sourceRoot, fromHome, maps, brand, legacySource: options.legacySource, hostMaps, fs: fsImpl });
  if (pinPlan.legacySource.reason && options.legacySource) return { usage: pinPlan.legacySource.reason };
  result.pinnedDefaults = pinPlan.items;
  result.telemetryEndpoint = pinPlan.telemetryEndpoint;
  result.pinnedDefaultNotes = [...pinPlan.notes];
  result.legacySource = pinPlan.legacySource;
  if (dryRun) {
    result.pinnedDefaults = result.pinnedDefaults.map((item) => ({ ...item, wroteTo: null }));
    result.pinnedDefaultNotes.push('dry run: the pinned defaults are planned, not written');
  }
  const agentConfigPlan = planAgentConfig({ legacySource: options.legacySource, sourceRoot, fromHome, fromDataDir, targetRoot, maps, brand, fs: fsImpl });
  result.agentConfig = agentConfigSummary(agentConfigPlan);
  result.agentConfigNotes = [...agentConfigPlan.notes];
  return { pinPlan, agentConfigPlan };
}

// The installer's own version, for migrated-from.json. Read (not required) so this module's require list
// stays node: builtins + siblings, exactly like the modules beside it.
function readInstallerVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8')).version || null;
  } catch {
    return null; // HANDLE: the version is informational; an unreadable manifest must not fail a good run
  }
}

// The `done` step's body: the receipt, only on a complete success.
function writeReceipt({ targetRoot, sourceRoot, result, now = () => null, fs: fsImpl = fs }) {
  const applied = result.files.applied || {};
  const receipt = {
    schema: RECEIPT_SCHEMA,
    from: sourceRoot,
    at: now(),
    installerVersion: readInstallerVersion(),
    dbs: result.dbs.map((db) => ({ file: db.file, target: db.target, rows: db.migrated ? db.migrated.rows : null })),
    files: {
      copied: applied.copied || 0,
      transformed: applied.transformed || 0,
      renamed: applied.renamed || 0,
      // The bytes carried unchanged into <target>/legacy-archive/, and the number of
      // entries the file step recorded in migrate/files-manifest.json.
      archived: applied.archived || 0,
      // The nested SQLite files the copy pass snapshotted instead of byte-copying.
      snapshotted: applied.snapshotted || 0,
      manifest: (result.files.manifest && result.files.manifest.entries) || 0,
      skipped: applied.skipped || 0,
      rebuild: applied.rebuild || 0,
      // Planned SOURCE paths that had VANISHED by the time the copy reached them (a live source rotates:
      // the scrollback archive seals `<hour>.rows.jsonl` to `.gz` and unlinks the plain part). COUNTS and
      // relative NAMES only -- never contents. The successor file is carried by the next catch-up pass.
      vanished: {
        count: (applied.vanished && applied.vanished.count) || 0,
        sample: (applied.vanished && applied.vanished.sample) || [],
      },
    },
    // identity-carry.js: the host fingerprints the real cut-over re-stamped, so the migrated install
    // boots as the same install instead of as a clone. Counts only -- a fingerprint is never recorded.
    identityCarry: result.identityCarry
      ? { files: result.identityCarry.files || 0, rows: result.identityCarry.rows || 0, skipped: [...(result.identityCarry.skipped || [])] }
      : null,
  };
  fsImpl.writeFileSync(path.join(targetRoot, RECEIPT_NAME), `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
  return { postcondition: `${RECEIPT_NAME} written` };
}

// ---- the two steps that own this manifest ---------------------------------------------------------
//
// They live here (rather than inline in index.js, which is at its file-size cap) because they are the
// manifest's own lifecycle: write it as the copy runs, then check the target against it. The carries
// that RIDE the file step -- the pinned legacy defaults, the agent's config file, the clean-shutdown
// marker -- are part of that step, so they are here too, next to the entry each one invalidates.

// The sidecar rule: a `<db>-wal` / `<db>-shm` / `<db>-journal` beside a database the
// run PLANNED is part of that database, not a file the copy dropped. The engine snapshots such a
// database from a staged copy of the db AND its `-wal` (`VACUUM INTO`, one consistent file), and
// SQLite rebuilds the `-shm` index from the log, so the sidecar was read by the copy.
//
// `accountFiles` (files.js) walks the source tree independently at the END of the run and compares it
// with what `applyFiles` reached, and the plan's own `*-wal`/`*-shm` entries only exist for sidecars
// that were already there when the plan walked -- a sidecar created at any point AFTER that walk (a
// reader opening a WAL database read-only is the classic one) is a file the walk sees and the plan
// never decided about, which is what the refusal below names. files.js cannot know the plan's database
// set, so the rule is applied here, on its result: the sidecars of the databases the run planned and
// migrated are marked reached before the accounting reads it. A sidecar beside anything that is NOT a
// planned database is left exactly as it was -- an unaccounted file the run refuses.
const SIDECAR_SUFFIXES = Object.freeze(['-wal', '-shm', '-journal']);

// The sidecar files of `dbPath` that really exist, by lstat (a directory named `x.db-wal` is not one).
function existingSidecars(dbPath, fsImpl) {
  const present = [];
  for (const suffix of SIDECAR_SUFFIXES) {
    const sidecar = `${dbPath}${suffix}`;
    try {
      if (fsImpl.lstatSync(sidecar).isFile()) present.push(sidecar);
    } catch {
      // expected: a database with no such sidecar (the ordinary case)
    }
  }
  return present;
}

/**
 * Mark `applied.reached` with the sidecars of every PLANNED database: a `db` entry the engine migrates,
 * AND a `copy`/`rename` entry whose source IS a SQLite database -- `copyEntry`/`copyDir` SNAPSHOT
 * such a file, `VACUUM INTO` folding its committed `-wal` writes and rebuilding the `-shm` from the log.
 * The same set `markReached` marks for a planned file, widened to the `-wal`/`-shm`/`-journal` files that
 * belong to it -- including one created after the plan walked (a reader opening a WAL database read-only
 * is the classic case), which the plan's own excludes could not have named.
 *
 * A sidecar beside anything that is NOT a database is left alone (the `hasSqliteMagic` test): such a file
 * is an unaccounted file the run still refuses, so the rule is not a blanket exemption.
 *
 * Returns `applied` for the caller's convenience.
 */
function markPlannedSidecarsReached(plan, applied, fsImpl = fs) {
  const reached = (applied && applied.reached) || null;
  if (!reached) return applied;
  for (const entry of (plan && plan.entries) || []) {
    const kind = actionKind(entry.action);
    if (kind !== 'db' && kind !== 'copy' && kind !== 'rename') continue;
    const src = path.resolve(entry.src);
    const sidecars = existingSidecars(src, fsImpl);
    if (!sidecars.length) continue;
    // A `db` entry's sidecars belong to the engine's render whatever their class. A copy/rename entry is
    // folded in only when its base really IS a database: a plain file's `x-wal` beside it is an ordinary
    // file the run must still account for (the decoy case the WAL-source test pins).
    if (kind !== 'db' && !hasSqliteMagic(src, fsImpl)) continue;
    for (const sidecar of sidecars) reached.add(sidecar);
  }
  return applied;
}

/**
 * The `transform-files` step's body.
 *
 * @returns {{ applied: object, manifest: { file: string, entries: number } }}
 */
function runFileStep({ plan, maps, manifest, targetRoot, targetDataDir, pinPlan, envPlan = null, agentConfigPlan, result, fs: fsImpl = fs, now = () => null, stagingDir = null }) {
  const applied = applyFiles(plan, { maps, manifest, stagingDir });
  // Files seen vs files reached (after the real-home unreadable-directory finding): a source file the
  // copy never decided anything about is a silent drop; verify-files and the receipt both refuse it.
  // A sidecar of a database this run PLANNED is not such a file -- see
  // markPlannedSidecarsReached.
  if (result) result.filesAccounting = accountFiles(plan, markPlannedSidecarsReached(plan, applied, fsImpl));
  // The undeclared nested databases this pass had to snapshot instead of byte-copy,
  // with their brand/home-path cell counts. Reported on the run (counts only), never rewritten.
  if (result) result.nestedDbs = applied.nestedDbs || [];
  // The overlay translation's report -- how many overlay files were written, how many JSON
  // keys moved through the run's map, and the keys that carried no brand token at all (kept as written).
  // Counts and KEY NAMES only; never a value and never a file's contents.
  if (result) result.overlays = applied.overlays || { files: 0, mappedKeys: 0, unmapped: [] };
  // The legacy service's effective env lands in the `.env` the dotenv transform just
  // wrote, BEFORE the pinned defaults (so a pin keeps winning where they overlap). It may CREATE the
  // file (the real installs keep their settings in the repo `.env`, not in `<data>/.env`): those are the
  // owner's settings carried from the source, so the file is recorded even when no entry existed yet.
  const adoptedEnv = applyEnvAdoption(envPlan, { targetDataDir, fs: fsImpl });
  if (result) result.envAdoptedWritten = adoptedEnv.written;
  if (adoptedEnv.file && fsImpl.existsSync(adoptedEnv.file)) {
    rerecordTargetFile({ manifest, targetRoot, file: adoptedEnv.file, fs: fsImpl, modified: 'env-adoption', create: true });
  }
  // The pinned legacy defaults are part of the file step: they land in the `.env` the dotenv transformer
  // just wrote, and a resumed run finds them already there (the step is skipped). The pin APPENDS to it,
  // so the bytes the transform produced are no longer the bytes on disk: the entry is re-recorded from
  // the target (`modified` says who wrote last) and verify-files checks it by hash instead of re-deriving
  // it -- without that, the run would refuse its own deliberate second write.
  const pinned = applyPinnedDefaults(pinPlan, { targetDataDir, fs: fsImpl });
  if (result) result.pinnedDefaultsWritten = pinned.written;
  if (pinned.file && fsImpl.existsSync(pinned.file)) {
    rerecordTargetFile({ manifest, targetRoot, file: pinned.file, fs: fsImpl, modified: 'pinned-defaults' });
  }
  // The agent's own config rides the same step, for the same reason: the file step already owns
  // "everything that is not a DB", and the carry is journaled with it (a resumed run skips it). It NEVER
  // overwrites: a config the target already has wins, and the run says `kept existing`.
  const carried = applyAgentConfig(agentConfigPlan, { fs: fsImpl });
  if (result) {
    result.agentConfigWritten = carried;
    if (result.agentConfig) result.agentConfig.action = carried.action;
  }
  // The clean-shutdown marker rides this step for the same three reasons: the DBs are verified by now, so
  // a stopped source is a fact rather than an assumption; it is journaled with the step, so a resume does
  // not repeat it; and it is written only on a run that reaches this step, so a dry run writes nothing.
  const marker = writeCleanShutdownMarker({ targetDataDir, fs: fsImpl, at: now() });
  if (result) result.cleanShutdownMarker = marker;
  // The manifest must exist even on a target with nothing to carry, so `verify-files` can tell "nothing
  // was carried" from "the manifest is missing".
  manifest.flush({ force: true });
  return { applied, manifest: { file: manifest.file, entries: manifest.count() } };
}

/**
 * The `transform-files` step's RESUME half: this run did not perform the step, so its counts come back out
 * of the journal (the receipt needs them) and the two carries are read back from the target -- never by
 * re-running the step, which would overwrite.
 */
function resumeFileStage({ journal, result, targetRoot, targetDataDir, fs: fsImpl = fs }) {
  if (result.files.applied || !journal.files) return false;
  // `vanished` rides the journal too (the sync applier records it in `applied`, `syncApplied`); normalise it
  // so a journal an OLDER run wrote still leaves the run result with the field `writeReceipt` reads.
  result.files.applied = { ...journal.files, vanished: journal.files.vanished || { count: 0, sample: [] } };
  result.files.manifest = { file: manifestPath(targetRoot), entries: journal.files.manifest || 0 };
  // A resumed run reads the overlay report back out of the journal (it is enumerable, so the
  // journal carried it), exactly as it does the file counts -- never by translating the tree again.
  result.overlays = result.files.applied.overlays || { files: 0, mappedKeys: 0, unmapped: [] };
  // A plan that carried nothing stays `not carried` whatever happens to be at the target path.
  if (result.agentConfig && result.agentConfig.action === null) {
    const landed = result.agentConfig.carried && fsImpl.existsSync(result.agentConfig.target.file);
    result.agentConfig.action = landed ? 'kept existing' : 'not carried';
  }
  result.cleanShutdownMarker = readCleanShutdownMarker({ targetDataDir, fs: fsImpl });
  return true;
}

// The absolute SOURCE paths the run's own manifest recorded, for the entries that name one: `src` is a
// path relative to the plan's source root. A TRANSFORM entry records it (files.js `writeTransformed`), and
// so does a sync COPY/ARCHIVE/ADOPT entry (sync/files-delta.js `sourceTaggedManifest`/`tryAdopt`); a
// from-scratch copy/archive/snapshot entry records only the target-relative `rel` (files.js
// `recordCopy`/`copyEntry`/`snapshotEntry`), so those contribute nothing here. The carried-path guard reads
// this to tell a file the run WROTE (its source is in the manifest, and a missing target is a real orphan)
// from one that appeared AFTER the file census (a live service wrote it mid-pass; its source is in no
// entry) -- the latter is counted, never refused. null when there is no manifest, or no source root to
// resolve `src` against; the guard then keeps its pre-existing rule exactly.
function carriedSourcesFromManifest(manifest, srcRoot) {
  if (!manifest || !Array.isArray(manifest.entries) || typeof srcRoot !== 'string' || !srcRoot) return null;
  const sources = new Set();
  for (const entry of manifest.entries) {
    if (entry && typeof entry.src === 'string' && entry.src) sources.add(path.resolve(srcRoot, entry.src));
  }
  return sources;
}

/**
 * The `verify-files` step's body: re-hash every target file the manifest names. A copy
 * or archive entry must equal its manifest sha256 and size; a transform entry is re-derived by re-running
 * the same transformer on the CURRENT source bytes. Read-only, so a resume re-runs it over everything.
 *
 * `carriedPaths` (the run's own decisions, as data: the source/target homes, the per-database entries
 * with their column manifests and the file plan) runs the CARRIED-PATH guard on the same pass: every
 * `path` cell under the source home must name a file the target holds, and every source name carrying a
 * carried session id must be in the target under that name. Its counts land on the outcome
 * (`carriedPaths`) and its refusals become mismatches, so the run refuses instead of orphaning a
 * transcript. The manifest this step already read is handed to the guard as the set of source paths the
 * run recorded (`carriedSourcesFromManifest`), so a file that appeared after the file census is counted
 * rather than refused. Omitted (a caller that has no run behind it, an older test) the guard does not run.
 *
 * The entries it TOLERATED because their source had vanished are reported as a count (`vanished`), never a
 * refusal: a live source deletes files under the pass, and the pass that writes the manifest (a sync copy,
 * an adoption) names its source so this can be told from a file the run genuinely lost.
 *
 * @returns {{ ok: boolean, checked: number, mismatches: string[], carriedPaths: object|null,
 *   vanished: { count: number, sample: string[] }, postcondition: string }}
 */
function runVerifyFilesStep({ targetRoot, srcRoot, maps, fs: fsImpl = fs, accounting = null, carriedPaths = null }) {
  const manifest = readManifest(targetRoot, fsImpl);
  const vanishedSample = [];
  let vanishedCount = 0;
  const outcome = verifyFiles({
    targetRoot,
    srcRoot,
    manifest,
    maps,
    transform: runTransformer,
    fs: fsImpl,
    onVanished: (rel) => {
      vanishedCount += 1;
      if (vanishedSample.length < VANISHED_SAMPLE_LIMIT) vanishedSample.push(rel);
    },
  });
  // `accounting` is this run's own (a resumed run whose file step was already done has none to check).
  // It was computed over a plan whose databases' sidecars were marked reached (`markPlannedSidecarsReached`
  // in runFileStep), so a `-wal`/`-shm`/`-journal` beside a migrated database is not named here.
  if (accounting && accounting.unaccounted > 0) {
    outcome.ok = false;
    outcome.mismatches.push(`${accounting.unaccounted} of ${accounting.seen} source file(s) were never reached by the copy (unaccounted): ${accounting.unaccountedNames.join(', ')}`);
  }
  const guard = carriedPaths ? checkCarriedPaths({ ...carriedPaths, fs: fsImpl, carriedSources: carriedSourcesFromManifest(manifest, srcRoot) }) : null;
  if (guard && !guard.ok) {
    outcome.ok = false;
    outcome.mismatches.push(...guard.refusals);
  }
  return {
    ...outcome,
    carriedPaths: guard ? guard.counts : null,
    // The count is exact; the sample is bounded, mirroring the run receipt's `files.vanished` shape.
    vanished: { count: vanishedCount, sample: vanishedSample },
    postcondition: `${outcome.checked} file(s) verified against ${MANIFEST_NAME}`,
  };
}

module.exports = {
  rotatingArchiveSourceRels,
  MANIFEST_NAME,
  MANIFEST_SCHEMA,
  MIGRATE_DIR_NAME,
  ACTIONS,
  manifestPath,
  readManifest,
  writeManifestFile,
  appendManifestEntries,
  manifestDigest,
  createManifestWriter,
  rerecordTargetFile,
  relToPosix,
  sha256FileSync,
  sha256Of,
  verifyFiles,
  runFileStep,
  resumeFileStage,
  runVerifyFilesStep,
  formatCarriedPaths,
  planFileCarries,
  writeReceipt,
  readInstallerVersion,
  RECEIPT_NAME,
  RECEIPT_SCHEMA,
};
