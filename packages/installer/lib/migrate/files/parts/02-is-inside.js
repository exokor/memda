'use strict';
const S = require('../state');
const parchiveDst = require('./01-archive-dst');
const poverlay = require('./03-translate-overlay');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const DOTENV_ASSIGNMENT = /^([^\S\r\n]*)(export[^\S\r\n]+)?([A-Za-z_][A-Za-z0-9_.]*)([^\S\r\n]*=[^\S\r\n]*)([\s\S]*)$/;
const SESSION_META_TYPE = 'session_meta';
const JSONL_VERSION_TAG = /-jsonl-v\d+$/;
const TAG_TOKEN = /^\S+$/;



function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// Resolve `p` the way the filesystem would SEE it, without requiring `p` to exist: find the deepest
// ancestor that is there, realpath THAT, and re-attach the names below it. Realpathing the ancestor is
// what matters -- a symlink on the way to a path is exactly the case a lexical check misses, and a
// destination this run has yet to create is still guarded through the deepest directory that IS there.
function realpathOfExisting(p, fsImpl = fs) {
  const names = [];
  let current = path.resolve(p);
  for (;;) {
    try {
      const real = fsImpl.realpathSync(current);
      return names.length ? path.join(real, ...names) : real;
    } catch {
      // expected: this level is not there yet -- climb one, carrying its name
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(p);
      names.unshift(path.basename(current));
      current = parent;
    }
  }
}

// Every write goes through here: it must land inside the target root and never under the source root.
//
// The two checks below are LEXICAL, and lexical is not enough: a destination reached
// THROUGH a symlink is not a destination at all. The incident was a link under the target root that
// pointed at a checkout OUTSIDE it; every path under it is lexically "inside" and physically is not, so
// a later rename wrote into the other tree. So the two sides are resolved the same way (through
// `realpathOfExisting`, which tolerates a not-yet-created tail on BOTH) and containment is required
// there too. Resolving both sides is what keeps a macOS `/var` -> `/private/var` spelling difference
// from reading as an escape.
function assertWritable(plan, dst, fsImpl = fs) {
  if (!isInside(plan.dstRoot, dst)) {
    throw new Error(`applyFiles: refusing to write outside the target root: ${dst}`);
  }
  if (isInside(plan.srcRoot, dst)) {
    throw new Error(`applyFiles: refusing to write under the source root: ${dst}`);
  }
  const realDst = realpathOfExisting(dst, fsImpl);
  const realRoot = realpathOfExisting(plan.dstRoot, fsImpl);
  if (!isInside(realRoot, realDst)) {
    throw new Error(`applyFiles: refusing to write through a link outside the target root: ${dst}`);
  }
}

// A REGULAR file by lstat: the type decision everywhere a path may be a symlink. The source tree this
// step walks can hold links (the rehearsal's copy carries them as links, backup.js), and a link is
// never opened through — its target is outside the tree being migrated, or gone.
function isRegularFileSync(file) {
  try {
    return fs.lstatSync(file).isFile();
  } catch {
    return false; // expected: absent or unreadable is not a regular file here
  }
}

// Does anything exist under this name, a link included? lstat, so the probe reports the NAME and never
// resolves what it points at (`existsSync`/`statSync` would follow a link out of the tree).
function lstatExists(file) {
  try {
    fs.lstatSync(file);
    return true;
  } catch {
    return false; // expected: nothing under this name, so there is nothing to record or exclude
  }
}

// A planned SOURCE path that is not there any more is NOT an internal error. A live source home rotates
// its files while the run is in flight: the scrollback archive gzips `<hour>.rows.jsonl` to
// `<hour>.rows.jsonl.gz` (tmp + rename) and UNLINKS the plain part (packages/ctm/lib/
// scrollback-archive-store.js:328-378), a log rotates, a temp file is pruned, an atomic rename replaces
// a name -- so a path the plan walked can be gone by the time the copy reaches it. ENOENT (the entry is
// gone) and ENOTDIR (a directory on the way to it is gone) are the two shapes that means; every other
// failure is a real error and still travels out. PANIC over a gone file is the bug: the run must skip
// it, count it and record its relative name (files.js `state.vanished`), never die with exit 3.
const VANISHED_CODES = new Set(['ENOENT', 'ENOTDIR']);
function isVanishedError(error) {
  return Boolean(error) && VANISHED_CODES.has(error.code);
}

// Record one planned SOURCE path that vanished before (or during) the copy: its name RELATIVE to the
// source root, POSIX. COUNTS and relative names only -- never contents, never an absolute path. The
// sample is bounded; the count is exact. Safe for a caller that passes its own state object (the
// incremental `--sync` applier does): the two fields are created on first use.
const VANISHED_SAMPLE_MAX = 20;
function recordVanished(plan, state, src) {
  if (!state) return;
  if (!Array.isArray(state.vanished)) { state.vanished = []; state.vanishedCount = 0; }
  state.vanishedCount += 1;
  if (state.vanished.length < VANISHED_SAMPLE_MAX) {
    const rel = plan && plan.srcRoot ? path.relative(plan.srcRoot, path.resolve(src)).split(path.sep).join('/') : String(src);
    state.vanished.push(rel);
  }
}

// The manifest key of a written file: its path relative to the target ROOT, with `/` separators (an
// archived file's key therefore starts with `legacy-archive/`).
function manifestRel(plan, dst) {
  return path.relative(plan.dstRoot, dst).split(path.sep).join('/');
}

// The recorded entry for `rel` when the target file is still the one that attempt wrote: it exists, it is
// a regular file, and its size is the size the copy was told to write (a transform entry records the
// SOURCE size separately, because a later writer inside the same step -- the pinned defaults appending to
// `.env` -- may have changed the target's length). A resumed run skips exactly these; anything
// else is copied again, and verify-files re-hashes the whole set afterwards.
function recordedDone(manifest, rel, dst, srcSize, fsImpl = fs) {
  const record = manifest && manifest.get(rel);
  if (!record) return null;
  const expected = typeof record.sourceBytes === 'number' ? record.sourceBytes : record.bytes;
  if (typeof expected !== 'number' || expected !== srcSize) return null;
  try {
    const stat = fsImpl.lstatSync(dst);
    if (!stat.isFile() || stat.size !== record.bytes) return null;
  } catch {
    return null; // HANDLE: a target that vanished is simply copied again
  }
  return record;
}

function sha256Of(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function recordCopy(manifest, plan, dst, stat, written) {
  if (!manifest) return;
  manifest.record({ rel: manifestRel(plan, dst), action: 'copy', bytes: written.bytes, sha256: written.sha256, mode: stat.mode & 0o7777 });
}

// A COPY-class file that IS a SQLite database is never byte-copied, it is SNAPSHOTTED
// (`VACUUM INTO`), so the target is one consistent file with no `-wal`/`-shm` beside it. The manifest
// records `action: "snapshot"`, the SOURCE sha256/size plus the snapshot's own sha256/bytes and its
// per-table row counts, which verify-files re-checks against the target (never against the live
// source). ARCHIVE members never come here: copyEntry carries them as exact bytes, with their
// sidecars (see there).
function snapshotEntry(src, dst, rel, stat, manifest, action, state) {
  // `VACUUM INTO` refuses an output file that already exists, and a resumed run can meet one: the killed
  // attempt wrote the snapshot and its manifest record never reached disk (the writer appends in batches).
  // The stale name -- this run's own half-done work, never source data -- goes first.
  S.unlinkIfPresent(dst, fs);
  let snap;
  try {
    snap = S.snapshotDatabase({ src, dst, stagingDir: state.stagingDir || null });
  } catch (error) {
    // RETHROW: only the archive class degrades (below); everywhere else an unreadable database is the
    // exit-1 named refusal asks for, and it travels out of the file step as one.
    if (!(action === 'archive' && error instanceof S.UnreadableDatabaseError)) throw error;
    const written = S.copyFileHashed(src, dst, stat.mode);
    fs.utimesSync(dst, stat.atime, stat.mtime);
    if (manifest) manifest.record({ rel, action: 'archive', bytes: written.bytes, sha256: written.sha256, mode: stat.mode & 0o7777 });
    return written.bytes;
  }
  fs.chmodSync(dst, stat.mode & 0o7777);
  fs.utimesSync(dst, stat.atime, stat.mtime);
  if (manifest) {
    manifest.record({
      rel,
      action: action === 'archive' ? 'archive' : 'snapshot',
      // The snapshot's own bytes/digest: what is on the target and what verify-files opens.
      bytes: snap.bytes,
      sha256: snap.sha256,
      mode: stat.mode & 0o7777,
      // The source main file AS READ (a live source moves, so this is a record, never a comparison)
      // and the row counts the snapshot arrived with.
      sourceBytes: snap.sourceBytes,
      sourceSha256: snap.sourceSha256,
      snapshot: true,
      tables: snap.tables,
    });
  }
  // An undeclared nested database -- one the column manifest does not name -- is REPORTED, not
  // rewritten: its brand-bearing and legacy-home-path cells are counted here (counts only, never a
  // value) and the run's result carries them.
  if (state) {
    state.snapshotted += 1;
    if (action !== 'archive') {
      const db = S.openReadOnly(dst);
      try {
        state.nestedDbs.push({ rel, tables: snap.tables, ...S.countBrandCells({ db }) });
      } finally {
        db.close();
      }
    }
  }
  return snap.bytes;
}

function copyEntry(src, dst, maps, plan, manifest, action = 'copy', state = null) {
  let stat;
  try {
    stat = fs.lstatSync(src);
  } catch (error) {
    if (!isVanishedError(error)) throw error; // RETHROW: any failure but a vanished source is real
    recordVanished(plan, state, src);
    return 0;
  }
  if (stat.isSymbolicLink()) {
    assertWritable(plan, dst);
    const target = maps.mapPath(fs.readlinkSync(src));
    // The holding directory may already carry a read-only source mode (fs-writable.js): owner write for
    // the duration, its recorded mode put back. A stale name at `dst` goes first; a DIRECTORY there stops
    // the run (EISDIR, RETHROW) rather than being replaced by a link.
    S.withWritableDir(path.dirname(dst), () => {
      S.unlinkIfPresent(dst, fs);
      fs.symlinkSync(target, dst);
    }, fs, plan.dstRoot);
    return Buffer.byteLength(target);
  }
  if (stat.isDirectory()) return copyDir(src, dst, maps, plan, manifest, action, state);
  if (stat.isFile()) {
    if (state && state.reached) state.reached.add(path.resolve(src));
    assertWritable(plan, dst);
    const rel = manifestRel(plan, dst);
    // A resumed run does not copy (or re-hash) what the killed attempt already recorded and left
    // byte-complete; verify-files re-hashes the whole set at the end either way.
    const done = recordedDone(manifest, rel, dst, stat.size);
    if (done) return done.bytes;
    // The destination directory may carry a read-only source mode (this file is planned apart from the
    // directory that holds it, or a previous run finished that directory): owner write for the write, its
    // recorded mode put back. Inside `copyDir` the parent is already owner-writable, so this costs no chmod.
    // The lstat above proved the file existed a moment ago; a source that vanishes in that window (the
    // live-source race the module header names) is skipped here, not raised.
    try {
      return S.withWritableDir(path.dirname(dst), () => {
        // An ARCHIVE member is carried as its exact bytes, database or not -- the archive is a faithful
        // point-in-time copy nobody in the new install reads, the source is quiesced so the bytes are
        // still, and its manifest sha256 must equal the source's. Only copy-class DBs are snapshotted.
        if (action !== 'archive' && S.hasSqliteMagic(src)) return snapshotEntry(src, dst, rel, stat, manifest, action, state);
        const written = S.copyFileHashed(src, dst, stat.mode);
        fs.utimesSync(dst, stat.atime, stat.mtime);
        if (manifest) manifest.record({ rel, action, bytes: written.bytes, sha256: written.sha256, mode: stat.mode & 0o7777 });
        return written.bytes;
      }, fs, plan.dstRoot);
    } catch (error) {
      if (!isVanishedError(error)) throw error; // RETHROW: only a vanished source is tolerated
      recordVanished(plan, state, src);
      return 0;
    }
  }
  // A socket, fifo or device node is transient state (recreated at boot); it is not carried over.
  return 0;
}
function childName(name, child, dstParent, maps, action) {
  if (action === 'archive' || !S.BRAND_DIR_NAMES.has(name)) return name;
  const mapped = maps.mapName(name);
  if (mapped === name) return name;
  // Only a DIRECTORY moves: a regular file the owner happened to name `memda` is their own byte.
  try {
    if (!fs.lstatSync(child).isDirectory()) return name;
  } catch {
    return name; // HANDLE: an entry that vanished is not a directory to rename
  }
  // A source that already holds BOTH names keeps both (the legacy one verbatim): renaming onto an
  // existing directory would merge two trees into one, and this step never merges.
  try {
    if (fs.lstatSync(path.join(dstParent, mapped)).isDirectory()) return name;
  } catch {
    // expected: the target name is free, which is the only case this step renames in
  }
  return mapped;
}

function copyDir(src, dst, maps, plan, manifest, action = 'copy', state = null) {
  assertWritable(plan, dst);
  // A directory the plan named (or a sub-directory the walk listed a moment ago) that is gone now is not
  // an internal error: the source rotates. Skip it, count it, never create the target directory.
  let stat;
  try {
    stat = fs.lstatSync(src);
  } catch (error) {
    if (!isVanishedError(error)) throw error; // RETHROW: only a vanished source is tolerated
    recordVanished(plan, state, src);
    return 0;
  }
  // The children are listed BEFORE the target directory is created, so a source directory that vanishes
  // between the lstat above and here leaves no empty ghost directory on the target.
  let names;
  try {
    names = fs.readdirSync(src);
  } catch (error) {
    if (!isVanishedError(error)) throw error; // RETHROW: an unreadable directory is plan-stage's refusal
    recordVanished(plan, state, src);
    return 0;
  }
  // Read-only-directory rule (fs-writable.js): create -- or, on a resumed run, RE-OPEN -- the target
  // directory OWNER-WRITABLE, because a directory whose source mode is 0555 cannot hold the children
  // written below. The exact source mode goes on at the chmod at the end of this function, once every
  // child is in; nothing here is a final mode.
  S.openDirForWrite(dst, stat.mode, fs);
  let bytes = 0;
  for (const name of names.sort()) {
    const child = path.join(src, name);
    // The engine's own files (the brain, its -wal/-shm and the brain identity file) and the nested
    // archive sets are never byte-copied here: each is planned as its own entry.
    // Reached by the plan's own decision (each is carried by its own entry or by the engine).
    if (plan.excludes && plan.excludes.has(path.resolve(child))) {
      if (state && state.reached) markReached(child, state.reached);
      continue;
    }
    // A database is SNAPSHOTTED, so its journal sidecars must not be copied separately -- the
    // snapshot already carries every committed write, and a `-wal`/`-shm` beside the target would
    // turn one consistent file back into a pair SQLite has to recover. A sidecar whose base file is
    // not a database is an ordinary file and is copied as one. The base is typed by LSTAT first: the
    // 16-byte header sniff opens it, and a base that is a link (a link the rehearsal's copy carries
    // as a link) must never be opened through. Skipping a `-wal`/`-shm` whose base is a link would
    // also lose the sidecar with no snapshot to fold it into; carried, it is a plain file.
    if (action !== 'archive' && (name.endsWith('-wal') || name.endsWith('-shm')) && isRegularFileSync(child.slice(0, -4)) && S.hasSqliteMagic(child.slice(0, -4))) {
      if (state && state.reached) state.reached.add(path.resolve(child)); // folded into the snapshot
      continue;
    }
    const dstName = childName(name, child, dst, maps, action);
    if (dstName !== name && state) state.brandDirsRenamed += 1;
    bytes += copyEntry(child, path.join(dst, dstName), maps, plan, manifest, action, state);
  }
  // Set the directory's own mode/mtime last: writing a child updates both.
  fs.chmodSync(dst, stat.mode & 0o7777);
  fs.utimesSync(dst, stat.atime, stat.mtime);
  return bytes;
}

// ---- transformers -------------------------------------------------------------------------------

function parseJson(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (error) {
    if (error instanceof SyntaxError) return { ok: false, value: null }; // HANDLE: not JSON -> nothing to map, copied as is
    throw error; // RETHROW: no other parse failure is expected
  }
}

// Re-serialize keeping key order, two-space indented when the source was multi-line, compact
// otherwise; a trailing newline the source had is preserved.
function reserialize(sourceText, value) {
  if (!sourceText.includes('\n')) return JSON.stringify(value);
  const body = JSON.stringify(value, null, 2);
  return sourceText.endsWith('\n') ? `${body}\n` : body;
}

function assignKey(out, key, value, what) {
  if (Object.prototype.hasOwnProperty.call(out, key)) {
    throw new Error(`${what}: rename collides on key ${JSON.stringify(key)}`);
  }
  out[key] = value;
}

// config.json: keys renamed with mapName (e.g. `memdaToken`), string values path-mapped. Secret
// values are never special-cased and never logged; they ride as bytes.
function transformConfigJson(text, maps) {
  const parsed = parseJson(text);
  if (!parsed.ok) return text;
  const state = { changed: false };
  const out = (function walk(node) {
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === 'object') {
      const obj = {};
      for (const [key, value] of Object.entries(node)) {
        const nextKey = maps.mapName(key);
        if (nextKey !== key) state.changed = true;
        assignKey(obj, nextKey, walk(value), 'config-json');
      }
      return obj;
    }
    if (typeof node === 'string') {
      const next = maps.mapPath(node);
      if (next !== node) state.changed = true;
      return next;
    }
    return node;
  })(parsed.value);
  return state.changed ? reserialize(text, out) : text;
}

// The home-root config.json -- the plugin HOST's own config in the DEFAULT layout
// (`<home>/<current home dir>/config.json`; packages/shared/plugin-host/index/parts/01-plugin-error.js
// `readConfiguredPlugins`, settings.js `pluginHome`, MEMDA_PLUGINS_CONFIG unset). Its top-level
// `plugins` array lists the specs the host resolves: an ABSOLUTE directory under the legacy home names a
// plugin the file step carried to the new home, so the carried config must move with it or the host
// resolves nothing once the legacy directory moves aside. ONLY the `plugins` array's string
// entries are touched, and only through mapPath -- which rewrites a path under the legacy home and
// leaves a package name, a relative path and an absolute path outside the home exactly as written; a
// non-string entry is kept verbatim. Every other key and value (pluginsDisabled, the per-plugin
// sections) rides byte for byte, and unchanged text is returned as it came in.
function transformPluginHostConfigJson(text, maps) {
  const parsed = parseJson(text);
  if (!parsed.ok) return text;
  const value = parsed.value;
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Array.isArray(value.plugins)) return text;
  let changed = false;
  for (let i = 0; i < value.plugins.length; i += 1) {
    const spec = value.plugins[i];
    if (typeof spec !== 'string') continue;
    const next = maps.mapPath(spec);
    if (next !== spec) {
      value.plugins[i] = next;
      changed = true;
    }
  }
  return changed ? reserialize(text, value) : text;
}

// mcp-gateway.json: the brand MCP server name (`memda`, packages/agent/lib/mcp-integration.js:47) is a key
// under `mcpServers`; those keys go through mapName, and every string value (command, args, cwd, env,
// url) is path-mapped.
function transformMcpGatewayJson(text, maps) {
  const parsed = parseJson(text);
  if (!parsed.ok) return text;
  const state = { changed: false };
  const out = (function walk(node, namesHere) {
    if (Array.isArray(node)) return node.map((value) => walk(value, false));
    if (node && typeof node === 'object') {
      const obj = {};
      for (const [key, value] of Object.entries(node)) {
        const nextKey = namesHere ? maps.mapName(key) : key;
        if (nextKey !== key) state.changed = true;
        assignKey(obj, nextKey, walk(value, key === 'mcpServers'), 'mcp-gateway-json');
      }
      return obj;
    }
    if (typeof node === 'string') {
      const next = maps.mapPath(node);
      if (next !== node) state.changed = true;
      return next;
    }
    return node;
  })(parsed.value, false);
  return state.changed ? reserialize(text, out) : text;
}

// gws-account-map.json: string values hold data-dir paths; keys are untouched.
function transformGwsAccountMapJson(text, maps) {
  const parsed = parseJson(text);
  if (!parsed.ok) return text;
  const state = { changed: false };
  const out = (function walk(node) {
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === 'object') {
      const obj = {};
      for (const [key, value] of Object.entries(node)) obj[key] = walk(value);
      return obj;
    }
    if (typeof node === 'string') {
      const next = maps.mapPath(node);
      if (next !== node) state.changed = true;
      return next;
    }
    return node;
  })(parsed.value);
  return state.changed ? reserialize(text, out) : text;
}

// brain identity file (packages/shared/host-identity.js:94 writeIdentityFile: { instanceId, createdAt,
// hostFingerprint, source }): the instance id carries the identity prefix. The file's own name is
// mapped by the class entry, not here.
function transformBrainIdentityJson(text, maps) {
  const parsed = parseJson(text);
  if (!parsed.ok) return text;
  const value = parsed.value;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return text;
  let changed = false;
  for (const key of ['instanceId', 'instance_id']) {
    if (typeof value[key] === 'string') {
      const next = maps.mapIdentity(value[key]);
      if (next !== value[key]) {
        value[key] = next;
        changed = true;
      }
    }
  }
  return changed ? reserialize(text, value) : text;
}

// The process-owned class a given run must drop, and WHY each name is in it. It is env-adoption.js's
// two per-class sets (the data-dir overrides, the process-owned values), widened with the
// run's OWN spelling of every name (`maps.mapName`: `MEMDA_PORT` -> `MEMDA_PORT` in the export) --
// derived from brand.js through the run's maps, never a literal list, so an injected brand pair is
// honoured and no second copy of the class can drift from the adoption step's. ONE object, so a caller
// that asks "would the transformer drop this key?" (the tests do) gets the transformer's own answer.
function dotenvProcessOwnedClass(maps) {
  const mapName = typeof maps.mapName === 'function' ? (name) => maps.mapName(name) : (name) => name;
  const widen = (names) => {
    const set = new Set(names);
    for (const name of [...set]) set.add(mapName(name));
    return set;
  };
  // The brand pair brand.js publishes: the class itself is brand.js data, and the run's own spelling
  // of each name is what `maps` adds below.
  const brand = { legacy: S.LEGACY, current: S.CURRENT };
  const dataDir = widen(S.dataDirKeySet(brand));
  const processOwned = widen(S.ownsProcessKeySet(brand));
  // A name as written (or as the run renames it) is in the class when either set holds it. The
  // caller passes the retired table's canonical name for the key too, so every retired spelling
  // reaches the class whichever way brand.js's two-way table records it.
  const hit = (set, name) => set.has(name) || set.has(mapName(name));
  return {
    isOwned: (name) => hit(dataDir, name) || hit(processOwned, name),
    reason: (name) => (hit(dataDir, name) ? S.DATA_DIR_REASON : S.OWNED_PROCESS_REASON),
  };
}

function mapDotenvValue(raw, maps) {
  const quote = raw[0];
  if (raw.length >= 2 && (quote === '"' || quote === "'") && raw[raw.length - 1] === quote) {
    return quote + maps.mapPath(raw.slice(1, -1)) + quote;
  }
  // A bare value keeps any trailing whitespace outside the path map.
  const trailing = /[^\S\r\n]*$/.exec(raw)[0];
  const body = raw.slice(0, raw.length - trailing.length);
  return maps.mapPath(body) + trailing;
}

function transformDotenv(text, maps) {
  const seen = new Set(); // the mapped keys already declared, first occurrence first
  const retiredEnvNames = maps.retiredEnvNames || {};
  const retiredEnvRenamed = [];
  const duplicates = [];
  const freshInstallDropped = [];
  const processOwnedDropped = [];
  const owned = dotenvProcessOwnedClass(maps);
  let changed = false;
  // Even indexes are line bodies, odd indexes the EOL that followed each one.
  const parts = String(text).split(/(\r\n|\n|\r)/);
  // Reserve canonical declarations before visiting retired lines, regardless of line order.
  const canonicalKeys = new Set();
  const canonicalNames = new Set(Object.values(retiredEnvNames));
  for (let i = 0; i < parts.length; i += 2) {
    const match = DOTENV_ASSIGNMENT.exec(parts[i]);
    if (match && canonicalNames.has(match[3])) canonicalKeys.add(match[3]);
  }
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i];
    const m = DOTENV_ASSIGNMENT.exec(line);
    if (!m) continue; // a comment, a blank line, or something this format does not claim
    const [, indent, exported, key, separator, rawValue] = m;
    const retired = Object.hasOwn(retiredEnvNames, key);
    const canonicalKey = retired ? retiredEnvNames[key] : key;
    const mappedKey = maps.mapName(canonicalKey);
    const collision = retired && canonicalKeys.has(canonicalKey);
    // A process-owned name never rides into the new home, in any spelling (the class comment above).
    // Checked BEFORE the rename bookkeeping: a name that is dropped is never reported as "renamed".
    // The line becomes a comment without its value, like every other dropped line.
    if (owned.isOwned(key) || owned.isOwned(canonicalKey)) {
      const reason = owned.reason(owned.isOwned(key) ? key : canonicalKey);
      processOwnedDropped.push({ key, reason });
      parts[i] = `# migrated: process-owned dropped: ${key}=`;
      changed = true;
      continue;
    }
    if (retired) retiredEnvRenamed.push({ from: key, to: mappedKey, ...(collision ? { collision: true } : {}) });
    // A fresh-install marker (env-adoption.js FRESH_INSTALL_ONLY_KEYS) never rides into a migrated
    // home, by key name only: the line becomes a comment without its value.
    if (S.FRESH_INSTALL_ONLY_KEYS.includes(canonicalKey)) {
      freshInstallDropped.push(key);
      parts[i] = `# migrated: fresh-install marker dropped: ${key}=`;
      changed = true;
      continue;
    }
    if (collision || seen.has(mappedKey)) {
      duplicates.push({ kept: mappedKey, droppedKey: key, ...(retired ? { retired: true } : {}) });
      parts[i] = `# migrated: duplicate of ${mappedKey}: ${key}=`;
      changed = true;
      continue;
    }
    seen.add(mappedKey);
    const next = `${indent}${exported || ''}${mappedKey}${separator}${mapDotenvValue(rawValue, maps)}`;
    if (next !== line) {
      parts[i] = next;
      changed = true;
    }
  }
  return changed ? { text: parts.join(''), meta: { duplicates, retiredEnvRenamed, freshInstallDropped, processOwnedDropped } } : text;
}

// recent-sessions-cache.json (`{ at, sessions: [...] }`; packages/ctm/server.js:15797
// _persistRecentSessionsCache / :15811 _loadPersistedRecentSessionsCache). It is NOT a pure cache:
// the loader serves the persisted top-N snapshot and advances the catalog generation, so dropping it
// changes /api/sessions/recent and /api/sessions/standup on the migrated instance. Its
// path leaves (packages/ctm/lib/recent-session-catalog-response.js:30 PATH_FIELDS: project,
// projectEntry, cwd, jsonlPath, sourcePath — plus the same keys on nested agent rows) are the only
// things that change: every string leaf that LOOKS like a path (absolute, or the `~/` form) goes
// through mapPath, while keys, key order, numbers, booleans, nulls and every other string stay
// exactly as they were. Unchanged text is returned verbatim.
function isPathLike(value) {
  return value.startsWith('/') || value.startsWith('~/');
}

function mapPathLeaves(node, maps, state) {
  if (Array.isArray(node)) return node.map((value) => mapPathLeaves(value, maps, state));
  if (node && typeof node === 'object') {
    const out = {};
    for (const [key, value] of Object.entries(node)) out[key] = mapPathLeaves(value, maps, state);
    return out;
  }
  if (typeof node === 'string' && isPathLike(node)) {
    const next = maps.mapPath(node);
    if (next !== node) state.changed = true;
    return next;
  }
  return node;
}

function transformRecentSessionsCacheJson(text, maps) {
  const parsed = parseJson(text);
  if (!parsed.ok) return text;
  const state = { changed: false };
  const out = mapPathLeaves(parsed.value, maps, state);
  return state.changed ? reserialize(text, out) : text;
}

// Rename `from` to `to` in place, keeping every other key and its position. A record that already
// carries the current key is left alone (renaming onto it would drop a field).
function renameRecordKey(record, from, to) {
  if (Object.prototype.hasOwnProperty.call(record, to)) return null;
  const out = {};
  for (const [key, value] of Object.entries(record)) out[key === from ? to : key] = value;
  return out;
}

function transformSessionMetaJsonl(text, maps) {
  const source = typeof text === 'string' ? text : '';
  const meta = { lines: 0, rewritten: 0, unparsed: 0 };
  if (!source) return { text: source, meta };
  // Even indexes are line bodies, odd indexes the EOL that followed each one (CRLF included), so an
  // untouched line -- body AND terminator -- is the very substring that came in.
  const parts = source.split(/(\r\n|\n|\r)/);
  let changed = false;
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i];
    if (!line) continue;
    meta.lines += 1;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      meta.unparsed += 1;
      continue; // HANDLE: a line this format does not claim is carried verbatim, and counted
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    let record = parsed;
    let rewrote = false;
    // (1) the brand object KEY and the schema tag INSIDE it: a record's identifier at its known
    // position (packages/agent/session-files.js:233). The current name comes from the RUN's maps, never from a
    // module-level brand (the export pair is injected), so tools' identity pair is a no-op here.
    const currentRecordKey = maps.mapName(S.LEGACY_RECORD_KEY);
    for (const key of new Set([S.LEGACY_RECORD_KEY, currentRecordKey])) {
      if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
      const brandObject = record[key];
      if (brandObject && typeof brandObject === 'object' && !Array.isArray(brandObject)) {
        const schema = brandObject.schema;
        if (typeof schema === 'string' && TAG_TOKEN.test(schema)) {
          const nextSchema = maps.mapValue(schema);
          if (nextSchema !== schema) {
            brandObject.schema = nextSchema;
            rewrote = true;
          }
        }
      }
      if (key !== currentRecordKey) {
        const renamed = renameRecordKey(record, key, currentRecordKey);
        if (renamed) {
          record = renamed;
          rewrote = true;
        }
      }
    }
    // (2) the top-level version and provider TAGS (packages/agent/coding/transcript-writer.js:8,40).
    for (const field of ['version', 'provider']) {
      const value = record[field];
      if (typeof value !== 'string' || !TAG_TOKEN.test(value)) continue;
      if (field === 'version' && !JSONL_VERSION_TAG.test(value)) continue;
      const next = maps.mapValue(value);
      if (next !== value) {
        record[field] = next;
        rewrote = true;
      }
    }
    // (3) the session-kind enum (the field this transform always claimed).
    if (record.type === SESSION_META_TYPE && typeof record.agentKind === 'string' && S.LEGACY_SESSION_AGENT_KINDS.has(record.agentKind)) {
      const next = maps.mapValue(record.agentKind);
      // In tools the brand pair is the identity, so a value already spelled the way this build writes it
      // (the whole legacy list, there) leaves the line byte-identical; in the export it becomes memda's.
      if (next !== record.agentKind) {
        record.agentKind = next;
        rewrote = true;
      }
    }
    if (!rewrote) continue;
    parts[i] = JSON.stringify(record);
    changed = true;
    meta.rewritten += 1;
  }
  return { text: changed ? parts.join('') : source, meta };
}

// Run one transformer. A transformer returns the new text, or `{ text, meta }` when it has something
// to report (the dotenv duplicate count); everything else is a bug in the manifest.
function runTransformer(id, text, maps) {
  const transform = S.TRANSFORMERS[id];
  if (!transform) throw new Error(`applyFiles: unknown transformer ${JSON.stringify(id)}`);
  const out = transform(text, maps);
  if (typeof out === 'string') return { text: out, meta: {} };
  if (out && typeof out === 'object' && typeof out.text === 'string') return { text: out.text, meta: out.meta || {} };
  throw new Error(`applyFiles: transformer ${JSON.stringify(id)} returned neither text nor { text }`);
}

function writeTransformed(src, dst, id, maps, plan, manifest, state = null) {
  assertWritable(plan, dst);
  // A transform entry whose source vanished between the plan and here is skipped and counted, exactly like
  // a copy: nothing is written, nothing is recorded, and the run is not failed over it.
  let stat;
  try {
    stat = fs.lstatSync(src);
  } catch (error) {
    if (!isVanishedError(error)) throw error; // RETHROW: only a vanished source is tolerated
    recordVanished(plan, state, src);
    return { bytes: 0, meta: {}, vanished: true };
  }
  const rel = manifestRel(plan, dst);
  // A resumed run does not re-read (or re-write) a transform it already recorded and left
  // byte-complete: the source is read once per run, never twice.
  const done = recordedDone(manifest, rel, dst, stat.size);
  if (done) return { bytes: done.bytes, meta: {}, skipped: true };
  // The source is read ONCE: the same buffer feeds the hash and the transformer. The lstat above
  // proved it existed a moment ago; a source that vanishes in that window is skipped, not raised.
  let source;
  try {
    source = fs.readFileSync(src);
  } catch (error) {
    if (!isVanishedError(error)) throw error; // RETHROW: only a vanished source is tolerated
    recordVanished(plan, state, src);
    return { bytes: 0, meta: {}, vanished: true };
  }
  const { text, meta } = runTransformer(id, source.toString('utf8'), maps);
  const written = Buffer.from(text, 'utf8');
  // Same rule as copyEntry: the destination directory may already carry a read-only source mode (a
  // transform entry planned apart from the directory that holds it, or a directory an earlier entry
  // finished at 0555), so owner write is added for the write and the recorded mode put back. A stale file
  // at `dst` -- the killed attempt's own write, whose manifest record never reached disk -- goes first,
  // since `writeFileSync` on a 0444 file is EACCES. The chmod/utimes below still set the exact source
  // mode and time.
  S.withWritableDir(path.dirname(dst), () => {
    S.unlinkIfPresent(dst, fs);
    fs.writeFileSync(dst, written, { mode: stat.mode & 0o7777 });
    fs.chmodSync(dst, stat.mode & 0o7777);
    fs.utimesSync(dst, stat.atime, stat.mtime);
  }, fs, plan.dstRoot);
  if (manifest) {
    manifest.record({
      rel,
      action: 'transform',
      bytes: written.length,
      sha256: sha256Of(written),
      // What a re-derivation needs, so verify-files can re-run this transformer on the source bytes
      // without the plan: the source path (relative to the source root) and the transformer id.
      sourceSha256: sha256Of(source),
      // The SOURCE file's size, so a resumed run recognises its own recorded work even when a later
      // writer in the same step changed the target's length (the pinned defaults append to `.env`).
      sourceBytes: stat.size,
      transform: id,
      src: path.relative(plan.srcRoot, src).split(path.sep).join('/'),
      mode: stat.mode & 0o7777,
    });
  }
  return { bytes: written.length, meta };
}

// Apply a plan. Refuses an unclassified plan; never touches `db` entries (the engine does). `manifest`
// is the run's files-manifest writer (files-manifest.js); a caller that passes none gets the same
// bytes with no manifest record.
function applyFiles(plan, { maps, manifest = null, stagingDir = null } = {}) {
  if (!plan || plan.ok !== true) {
    throw new Error('applyFiles: refusing, the plan is not ok (unclassified entries remain)');
  }
  if (!maps || typeof maps.mapPath !== 'function') throw new Error('applyFiles: maps is required');
  const stats = { copied: 0, transformed: 0, renamed: 0, skipped: 0, rebuild: [], archived: 0, snapshotted: 0, bytes: 0, duplicateKeys: 0, sessionMetaRewritten: 0, sessionMetaUnparsed: 0, jsonlIdentifiers: { files: 0, lines: 0, rewritten: 0, unparsed: 0 }, brandDirsRenamed: 0, dotenvProcessOwnedDropped: 0, nestedDbs: [] };
  // The `overlays` entry is TRANSLATED, not copied. Its report rides here: how many layer
  // files were written, how many JSON keys moved through the run's map, and the keys that carried no
  // brand token at all (kept as written, named for the operator -- never dropped).
  stats.overlays = { files: 0, mappedKeys: 0, unmapped: [] };
  // What the copy pass had to SNAPSHOT instead of byte-copying. `nestedDbs` is the
  // result-shaped report of the undeclared nested databases it found (counts only).
  // Every regular source file this pass REACHED, whatever it decided (carried, transformed, folded into a
  // snapshot, skipped or rebuilt by class, handed to the engine, or planned elsewhere). runFileStep
  // compares it with an independent walk of the source: a file nobody reached is a silent drop.
  const reached = new Set();
  // `stagingDir`: the run's own staging root (run-staging.js) -- an undeclared nested database's private
  // read copy goes there, never to the system temp folder. `null` keeps nested-sqlite.js's default.
  const state = { nestedDbs: stats.nestedDbs, snapshotted: 0, brandDirsRenamed: 0, reached, stagingDir, vanished: [], vanishedCount: 0 };
  for (const excluded of plan.excludes || []) markReached(excluded, reached);
  for (const entry of plan.entries) {
    const kind = parchiveDst.actionKind(entry.action);
    if (kind === 'skip') {
      stats.skipped += 1;
      markReached(entry.src, reached);
    } else if (kind === 'rebuild') {
      stats.rebuild.push(entry.name);
      markReached(entry.src, reached);
    } else if (kind === 'db') {
      markReached(entry.src, reached);
      // The engine migrates DB files; the file step routes them and nothing more.
    } else if (kind === 'copy' || kind === 'rename' || kind === 'archive') {
      // An archive entry is a byte copy like any other; only its DESTINATION makes it an archive
      // (the plan put it under <target>/legacy-archive/), and its manifest record says `archive`.
      // Inside either class, a file that IS a SQLite database is snapshotted instead (copyEntry).
      // A source that VANISHED between the plan and here (the live-source race) is counted as vanished,
      // never as carried: copyEntry returns 0 and bumps state.vanishedCount instead of throwing.
      const before = state.vanishedCount;
      stats.bytes += copyEntry(entry.src, entry.dst, maps, plan, manifest, kind === 'archive' ? 'archive' : 'copy', state);
      if (state.vanishedCount > before) continue;
      if (kind === 'archive') stats.archived += 1;
      else if (kind === 'rename') stats.renamed += 1;
      else stats.copied += 1;
    } else if (kind === 'translate-overlay') {
      // The overlay container. Its layers are TRANSLATED into REAL directories -- the source
      // may be a link (read through), the destination never is (a link under the target root is what
      // wrote into another tree). Every file is recorded with action `translate-overlay`.
      markReached(entry.src, reached);
      const overlay = poverlay.translateOverlayContainer(entry, { maps, plan, manifest, state });
      stats.overlays.files += overlay.files;
      stats.overlays.mappedKeys += overlay.mappedKeys;
      stats.overlays.unmapped.push(...overlay.unmapped);
      stats.skipped += overlay.skipped;
    } else if (kind === 'transform') {
      reached.add(path.resolve(entry.src));
      const { bytes, meta, vanished } = writeTransformed(entry.src, entry.dst, entry.action.transform, maps, plan, manifest, state);
      stats.bytes += bytes;
      if (vanished) continue; // counted as vanished by writeTransformed; not a transform this pass
      stats.transformed += 1;
      // dotenv alias collisions: a later key renamed onto one already declared (its value was
      // dropped and its line commented out). Counted, never printed.
      if (Array.isArray(meta && meta.duplicates)) stats.duplicateKeys += meta.duplicates.length;
      // dotenv process-owned drops: a name the new install supplies for itself, so the
      // carried `.env` never holds it. A COUNT only here; the names and their reasons are the
      // adoption step's own skip lines (env-adoption.js formatEnvAdoption), from the same class.
      if (Array.isArray(meta && meta.processOwnedDropped)) stats.dotenvProcessOwnedDropped += meta.processOwnedDropped.length;
      // session-meta-jsonl: how many session_meta lines the transform claimed and how many lines it
      // could not parse (both counts only -- never a line, a value or a surrounding byte), plus the
      // identifier-field counts of every JSONL file it walked (`files/ lines/ rewritten/ unparsed/`,
      // one line in the run summary). Counts and names only: never a line, a value or a byte.
      if (meta && typeof meta.rewritten === 'number') {
        stats.sessionMetaRewritten += meta.rewritten;
        stats.sessionMetaUnparsed += meta.unparsed || 0;
        stats.jsonlIdentifiers.files += 1;
        stats.jsonlIdentifiers.lines += meta.lines || 0;
        stats.jsonlIdentifiers.rewritten += meta.rewritten;
        stats.jsonlIdentifiers.unparsed += meta.unparsed || 0;
      }
    }
  }
  stats.snapshotted = state.snapshotted;
  stats.brandDirsRenamed = state.brandDirsRenamed;
  // Every planned source path that had vanished by the time the copy reached it (the live-source race:
  // the scrollback archive seals `<hour>.rows.jsonl` to `.gz` and unlinks the plain part, a log rotates,
  // a temp file is pruned). COUNTS and relative names only -- never contents. A vanished file is carried
  // by the next catch-up pass (its `.gz`/successor), so this is a report, never a refusal.
  stats.vanished = { count: state.vanishedCount, sample: state.vanished.slice(0, VANISHED_SAMPLE_MAX) };
  // Not enumerable: the set is for runFileStep's accounting, never part of a printed or JSON result.
  Object.defineProperty(stats, 'reached', { value: reached, enumerable: false });
  return stats;
}

// Mark every regular file at or under `p` as reached (a link or special file is never a carried file).
function markReached(p, reached) {
  let stat;
  try {
    stat = fs.lstatSync(p);
  } catch {
    return; // expected: an entry that is not there has nothing to account for
  }
  if (stat.isFile()) {
    reached.add(path.resolve(p));
    return;
  }
  if (!stat.isDirectory()) return;
  let names;
  try {
    names = fs.readdirSync(p);
  } catch {
    return; // expected: the plan stage already refused an unreadable source directory
  }
  for (const name of names) markReached(path.join(p, name), reached);
}

// Every regular file under `root`, by absolute path: the independent side of the accounting.
function regularFilesUnder(root, out = []) {
  let names;
  try {
    names = fs.readdirSync(root);
  } catch {
    return out; // expected: see markReached
  }
  for (const name of names) {
    const abs = path.join(root, name);
    let stat;
    try {
      stat = fs.lstatSync(abs);
    } catch {
      continue; // expected: vanished between readdir and lstat
    }
    if (stat.isDirectory()) regularFilesUnder(abs, out);
    else if (stat.isFile()) out.push(path.resolve(abs));
  }
  return out;
}

/**
 * Files seen vs files reached: the walk of the source the plan was made from, against what applyFiles
 * reached. `unaccounted` (and the first 20 names, relative to the source root) is every file the copy
 * never decided anything about -- the silent drop the receipt and verify-files both refuse.
 */
function accountFiles(plan, applied) {
  const reached = (applied && applied.reached) || new Set();
  const seen = regularFilesUnder(plan.srcRoot);
  const missing = seen.filter((abs) => !reached.has(abs));
  return {
    seen: seen.length,
    reached: seen.length - missing.length,
    unaccounted: missing.length,
    unaccountedNames: missing.slice(0, 20).map((abs) => path.relative(plan.srcRoot, abs).split(path.sep).join('/')),
  };
}

// The human-summary line for the JSONL identifier counts (`jsonl_identifiers files= lines= rewritten=
// unparsed=`), one line, COUNTS ONLY -- never a line, a value or a surrounding byte. It lives here so
// index.js's summary stays wiring (index.js is at its file-size cap): the caller adds
// `lines.push(...formatJsonlIdentifiers(result))` to formatMigrate. A run that carried no JSONL file
// prints nothing; a RESUMED run reads the counts back out of its journal (runFileStep's own record).
function formatJsonlIdentifiers(result) {
  const counts = result && result.files && result.files.applied && result.files.applied.jsonlIdentifiers;
  if (!counts || !counts.files) return [];
  return [`  jsonl_identifiers files=${counts.files} lines=${counts.lines} rewritten=${counts.rewritten} unparsed=${counts.unparsed}`];
}

// The human-summary line for the brand-spelled directories that moved with the brand inside a copied
// tree (`__memda__/` under the sessions tree, the transcript archive's per-provider directory): counts
// only. The caller pushes it from the same formatMigrate line as the JSONL counts.
function formatBrandDirs(result) {
  const renamed = result && result.files && result.files.applied && result.files.applied.brandDirsRenamed;
  if (!renamed) return [];
  return [`  brand_dirs renamed=${renamed}`];
}

// The human-summary line for the process-owned names the dotenv transform DROPPED from a carried
// `.env` (`dotenv_process_owned dropped=<n>`), one line, a COUNT ONLY -- never a name, a value or a
// surrounding byte. The names themselves are reported by the adoption step's own skip lines
// (env-adoption.js formatEnvAdoption), which reads the SAME class; this line says how many the
// data-folder `.env` had to lose. Pushed from the same formatMigrate line as the JSONL counts, so
// index.js (at its file-size cap) needs no new line. A run that dropped none prints nothing.
function formatDotenvProcessOwned(result) {
  const dropped = result && result.files && result.files.applied && result.files.applied.dotenvProcessOwnedDropped;
  if (!dropped) return [];
  return [`  dotenv_process_owned dropped=${dropped}`];
}

exports.isInside = isInside;
exports.realpathOfExisting = realpathOfExisting;
exports.assertWritable = assertWritable;
exports.isRegularFileSync = isRegularFileSync;
exports.isVanishedError = isVanishedError;
exports.recordVanished = recordVanished;
exports.lstatExists = lstatExists;
exports.manifestRel = manifestRel;
exports.recordedDone = recordedDone;
exports.sha256Of = sha256Of;
exports.recordCopy = recordCopy;
exports.snapshotEntry = snapshotEntry;
exports.copyEntry = copyEntry;
exports.childName = childName;
exports.copyDir = copyDir;
exports.parseJson = parseJson;
exports.reserialize = reserialize;
exports.assignKey = assignKey;
exports.transformConfigJson = transformConfigJson;
exports.transformPluginHostConfigJson = transformPluginHostConfigJson;
exports.transformMcpGatewayJson = transformMcpGatewayJson;
exports.transformGwsAccountMapJson = transformGwsAccountMapJson;
exports.transformBrainIdentityJson = transformBrainIdentityJson;
exports.dotenvProcessOwnedClass = dotenvProcessOwnedClass;
exports.mapDotenvValue = mapDotenvValue;
exports.transformDotenv = transformDotenv;
exports.isPathLike = isPathLike;
exports.mapPathLeaves = mapPathLeaves;
exports.transformRecentSessionsCacheJson = transformRecentSessionsCacheJson;
exports.renameRecordKey = renameRecordKey;
exports.transformSessionMetaJsonl = transformSessionMetaJsonl;
exports.runTransformer = runTransformer;
exports.writeTransformed = writeTransformed;
exports.applyFiles = applyFiles;
exports.markReached = markReached;
exports.regularFilesUnder = regularFilesUnder;
exports.accountFiles = accountFiles;
exports.formatJsonlIdentifiers = formatJsonlIdentifiers;
exports.formatBrandDirs = formatBrandDirs;
exports.formatDotenvProcessOwned = formatDotenvProcessOwned;
