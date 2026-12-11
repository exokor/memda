'use strict';

/**
 * The BOX side of the
 * hub's agent-skill bundle — a content-addressed blob store plus a manifest materializer.
 *
 * Layout under `<dataDir>/agent-bundles/`:
 *   blobs/<hh>/<hex>                 content store, 0444, hh = first two hex chars
 *   trees/<treeHashHex>/{claude,plugins,codex}/…   materialized read-only view, files 0444/0555,
 *                                                  dirs 0555 (the entry paths already carry the
 *                                                  `claude/`, `plugins/`, `codex/` prefixes)
 *   trees/<treeHashHex>.manifest.json              the manifest that tree was built from, the
 *                                                  GC's blob-reference source (never a tree itself)
 *   hubs/<peerInstanceId>.json       { treeHash, at } — the hub's CURRENT pointer
 *   sessions/<ctmSessionId>.json     { hubPeerId, createdTreeHash, at }
 *
 * Nothing is ever written into the box user's `~/.claude`; a bundle is a session overlay that
 * lives only here. A bundle is addressed by `treeHash = computeTreeHash(entries)` (the
 * builder), so identical content yields an identical directory on every hub. The box verifies
 * what it is given — every blob is re-hashed on receipt, the manifest is accepted only when the
 * recomputed tree hash matches the URL and every referenced blob is present at the declared size,
 * and materialization is temp-dir + rename so a partially written tree is never visible.
 *
 * Identity rules (the reason `AgentBundleError` exists): `hex` must be 64 lowercase hex chars and
 * `treeHash` the `sha256:<64 hex>` form (URL-encoded or raw — the URL carries it), so neither can
 * ever name a file outside this store. `peerInstanceId` / `ctmSessionId` become file names and are
 * held to `/^[A-Za-z0-9._-]{1,128}$/`.
 */

const crypto = require('crypto');
const fsp = require('fs/promises');
const path = require('path');

const { computeTreeHash } = require('./build');
const { atomicWriteFile } = require('../../atomic-write');
// The NTFS-safe chmod (win32 has only the read-only attribute, and setting it breaks the later
// delete/replace). The store never calls it with a mode that is not read-only.
const { chmodPortable } = require('@memda/shared/platform/secure-fs.js');

const HEX_RE = /^[0-9a-f]{64}$/;
const TREE_HASH_RE = /^sha256:([0-9a-f]{64})$/;
/** The id shape shared by peerInstanceId / ctmSessionId — they are file names, nothing more. */
const ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
/** = build.js's MAX_ENTRIES: the hub cannot produce more, so the box will not accept more. */
const MAX_ENTRIES = 20000;
/** Files are one of exactly two modes; dirs are always 0555. */
const FILE_MODES = new Set([0o444, 0o555]);
const DIR_MODE = 0o555;
/**
 * Every entry path starts with one of these roots. Adds `projects/` — the repo-scoped
 * subtree (`projects/<home-relative repo>/.claude/skills/…`), which a box announces through
 * `BOX_BUNDLE_CAPABILITIES` before the hub will ever send one.
 */
const PATH_PREFIXES = ['claude/.claude/skills/', 'plugins/', 'codex/', 'projects/'];
/**
 * The ONLY shape a `projects/` entry may take — one or two non-dot home-relative path
 * segments (the depth-2 bound), the item name, and at least one file under it. Everything
 * else is `agent_bundle_path_invalid`; `_validateEntryPath` applies the segment/escape rules first,
 * this regex is what keeps a `projects/` entry inside the repo layout.
 */
const PROJECT_ENTRY_RE = /^projects\/((?:[^/.][^/]*\/){1,2})\.claude\/skills\/[^/]+\/.+$/;
/**
 * What this box tells a hub it can accept, so the hub can feature-detect instead of
 * version-compare. Frozen and derived from `PATH_PREFIXES`, so the advertised capability and
 * the validator can never drift apart — the store test fails if they do.
 */
const BOX_BUNDLE_CAPABILITIES = Object.freeze({ prefixes: PATH_PREFIXES });

class AgentBundleError extends Error {
  constructor(code, status, details = {}) {
    super(code);
    this.name = 'AgentBundleError';
    this.code = code;
    this.status = status;
    if (Array.isArray(details.missing)) this.missing = details.missing;
  }
}

function storeRoot(dataDir) {
  return path.join(String(dataDir == null ? '' : dataDir), 'agent-bundles');
}

function _invalid() {
  return new AgentBundleError('agent_bundle_path_invalid', 422);
}

/** A blob hex, or `agent_bundle_path_invalid`. Never normalizes case: the name IS the hash. */
function _requireHex(value) {
  const hex = String(value == null ? '' : value).trim();
  if (!HEX_RE.test(hex)) throw _invalid();
  return hex;
}

/** `sha256:<64 hex>`, accepted URL-encoded (`sha256%3A…`) or raw, or `agent_bundle_path_invalid`. */
function _requireTreeHash(value) {
  const raw = String(value == null ? '' : value).trim();
  let decoded = raw;
  if (raw.includes('%')) {
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      // expected: a malformed percent-escape is just an invalid tree hash, not a server fault
      throw _invalid();
    }
  }
  const match = TREE_HASH_RE.exec(decoded);
  if (!match) throw _invalid();
  return { treeHash: `sha256:${match[1]}`, hex: match[1] };
}

function _requireId(value) {
  const id = String(value == null ? '' : value).trim();
  if (!ID_RE.test(id)) throw _invalid();
  return id;
}

function _blobPath(root, hex) {
  return path.join(root, 'blobs', hex.slice(0, 2), hex);
}

async function _statOrNull(target) {
  try {
    return await fsp.stat(target);
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return null;
    throw error;
  }
}

async function _exists(target) {
  return (await _statOrNull(target)) !== null;
}

async function _unlinkQuiet(target) {
  try {
    await fsp.unlink(target);
  } catch {
    /* expected: the temp file was never created, or the rename already consumed it */
  }
}

async function _readJsonOrNull(target) {
  let text;
  try {
    text = await fsp.readFile(target, 'utf8');
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return null;
    throw error;
  }
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    // expected: a torn/garbled pointer is a missing piece of information, not a reason to fail the
    // spawn — keeps bundle work unable to block or fail a session.
    return null;
  }
}

/** A relative POSIX path under one of the three bundle roots, with no way to escape the tree. */
function _validateEntryPath(value) {
  if (typeof value !== 'string' || value.length === 0) throw _invalid();
  if (value.startsWith('/')) throw _invalid();
  if (value.includes('\\')) throw _invalid();
  if (/[\u0000-\u001f]/.test(value)) throw _invalid();
  const segments = value.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') throw _invalid();
  }
  if (!PATH_PREFIXES.some((prefix) => value.startsWith(prefix))) throw _invalid();
  // `projects/` is a subtree with its own shape — the two home-relative segments, then the
  // repo's own `.claude/skills/<n>/` and a file. The segment rules above already reject `..`, so this
  // is what rejects a depth-3 repo (`projects/a/b/c/.claude/…`) or a dot segment (`projects/.x/…`).
  if (value.startsWith('projects/') && !PROJECT_ENTRY_RE.test(value)) throw _invalid();
  return value;
}

/**
 * The sorted, unique, home-relative repo roots a manifest's `projects/` entries
 * name (e.g. `['ws/example']`). Pure and total — any entry that is not a well-formed project entry
 * contributes nothing, so a manifest written before this change yields `[]`.
 *
 * @param {Array<{path?: string}>} entries
 * @returns {string[]}
 */
function projectRootsOf(entries) {
  const roots = new Set();
  for (const entry of Array.isArray(entries) ? entries : []) {
    const match = PROJECT_ENTRY_RE.exec(entry && typeof entry.path === 'string' ? entry.path : '');
    if (!match) continue;
    roots.add(match[1].replace(/\/+$/, ''));
  }
  return [...roots].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function _normalizeEntries(manifest, canonicalTreeHash) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw _invalid();
  if (manifest.schema !== 1) throw _invalid();
  if (!Array.isArray(manifest.entries)) throw _invalid();
  if (manifest.entries.length > MAX_ENTRIES) throw _invalid();
  const seen = new Set();
  const entries = [];
  for (const raw of manifest.entries) {
    if (!raw || typeof raw !== 'object') throw _invalid();
    const rel = _validateEntryPath(raw.path);
    if (seen.has(rel)) throw _invalid();
    seen.add(rel);
    if (!FILE_MODES.has(raw.mode)) throw _invalid();
    if (!Number.isInteger(raw.size) || raw.size < 0) throw _invalid();
    const sha256 = String(raw.sha256 == null ? '' : raw.sha256);
    if (!HEX_RE.test(sha256)) throw _invalid();
    entries.push({ path: rel, mode: raw.mode, sha256, size: raw.size });
  }
  if (computeTreeHash(entries) !== canonicalTreeHash) {
    throw new AgentBundleError('agent_bundle_tree_hash_mismatch', 422);
  }
  return entries;
}

/** Every directory in a freshly written tree, the root included (breadth-first, unordered). */
async function _collectDirs(rootDir) {
  const dirs = [rootDir];
  for (let index = 0; index < dirs.length; index += 1) {
    const dirents = await fsp.readdir(dirs[index], { withFileTypes: true });
    for (const dirent of dirents) {
      if (dirent.isDirectory()) dirs.push(path.join(dirs[index], dirent.name));
    }
  }
  return dirs;
}

/** Recursive remove that first drops read-only dirs back to writable (trees are 0555). */
async function _removeTree(target) {
  const stack = [target];
  while (stack.length) {
    const dir = stack.pop();
    let dirents;
    try {
      dirents = await fsp.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (error && error.code === 'ENOENT') continue;
      throw error;
    }
    try {
      await fsp.chmod(dir, 0o700);
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error;
      /* expected: the dir vanished between readdir and chmod — the removal below is already done */
    }
    for (const dirent of dirents) {
      if (dirent.isDirectory()) stack.push(path.join(dir, dirent.name));
    }
  }
  await fsp.rm(target, { recursive: true, force: true });
}

/**
 * Build `trees/<hex>` from the blobs. Copies (not hardlinks) so the 0444 inode is never a
 * shared, mutable-looking object. The lock order is everything BELOW the temp root (0555,
 * deepest-first) → `rename(tmp, treeDir)` → the published root itself (0555); see
 * Darwin's rename(2) needs write on
 * `old/..`, so a 0555 temp ROOT makes the rename itself fail with EACCES on macOS ≤15, while the
 * root stays owner-writable across the rename and is locked only once it is in its final place.
 * A rename race (another request materialized the same tree first) is not an error: `materialized:false`.
 */
async function _materialize(root, hex, treeDir, entries, { platform = process.platform, fs: chmodFs } = {}) {
  const tmp = path.join(root, 'trees', `.tmp-${hex}-${crypto.randomBytes(6).toString('hex')}`);
  try {
    await fsp.mkdir(tmp, { recursive: true });
    for (const entry of entries) {
      const target = path.join(tmp, ...entry.path.split('/'));
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.copyFile(_blobPath(root, entry.sha256), target);
      chmodPortable(target, entry.mode, { platform, fs: chmodFs });
    }
    // EVERY directory in the tree is 0555, not just the entry folders — mkdir's defaults are
    // whatever the umask says, and a writable intermediate would let a later spawn write into the
    // store. Deepest-first so a parent is never locked while a child still needs creating.
    // The temp ROOT is excluded: the
    // rename below needs write on `old/..`, so the root is locked only after it is published.
    const dirs = (await _collectDirs(tmp)).filter((dir) => dir !== tmp);
    dirs.sort((a, b) => b.split(path.sep).length - a.split(path.sep).length);
    for (const dir of dirs) chmodPortable(dir, DIR_MODE, { platform, fs: chmodFs });
    await fsp.rename(tmp, treeDir); // The root is still owner-writable here
    chmodPortable(treeDir, DIR_MODE, { platform, fs: chmodFs }); // A throw here propagates; re-locks on the next PUT
    return true;
  } catch (error) {
    await _removeTree(tmp);
    if (error && (error.code === 'EEXIST' || error.code === 'ENOTEMPTY')) return false;
    throw error; // RETHROW: a failed materialization must not be reported as "already present"
  }
}

async function _writeHubPointer(root, peerInstanceId, treeHash) {
  const dir = path.join(root, 'hubs');
  await fsp.mkdir(dir, { recursive: true });
  await atomicWriteFile(
    path.join(dir, `${peerInstanceId}.json`),
    JSON.stringify({ treeHash, at: Date.now() }),
  );
}

/** The hexes from `hashes` that this box does not hold, in input order, deduped. */
async function missingBlobs(dataDir, hashes) {
  const root = storeRoot(dataDir);
  const unique = [];
  const seen = new Set();
  for (const value of Array.isArray(hashes) ? hashes : []) {
    const hex = _requireHex(value);
    if (seen.has(hex)) continue;
    seen.add(hex);
    unique.push(hex);
  }
  const missing = [];
  for (const hex of unique) {
    if (!(await _exists(_blobPath(root, hex)))) missing.push(hex);
  }
  return missing;
}

// The writer owns its directory (git's object writer does the same): `_shardsInFlight` below tells
// gc.js's blob sweep to keep off a shard a `putBlob` is writing into, and `_openInShard` recreates the
// directory if a sweep that had ALREADY passed the guard's check still removes it (its rmdir was
// queued before this write registered — one such rmdir per sweep pass, and passes are single-flight).
//
// Both halves are needed. Removing the shard out from under a write is what answered a valid re-push
// with 500 (`agent_bundle_push_http_500`, the flake) — the sweep rmdirs every shard it leaves
// empty, unawaited after a materializing manifest PUT. The recursive mkdir throws ENOENT too: it
// answers an existing shard with EEXIST and then stats it, and a sweep can remove it in between. A
// bounded retry alone cannot settle that (under gate load several passes land inside one write, one
// per attempt); the guard removes the collisions, and the retry absorbs the one that was already in
// flight. Once the temp file exists the shard is non-empty and the sweep's rmdir cannot win at all.
const SHARD_OPEN_ATTEMPTS = 3;

/**
 * The shard directories a `putBlob` is creating/writing RIGHT NOW, by directory path. Process-local
 * on purpose: the box's only remover is this same process's sweep (lib/api/agent-bundles.js
 * `_scheduleGc` and the boot sweep in server.js, both gc.js's single-flight `scheduleCollectGarbage`),
 * so a write and the sweep that must not touch it coordinate through memory rather than a lock file.
 * Read by gc.js through `shardWriteInFlight`; nothing else touches it.
 */
const _shardsInFlight = new Map();

function _enterShard(dir) {
  _shardsInFlight.set(dir, (_shardsInFlight.get(dir) || 0) + 1);
}

function _leaveShard(dir) {
  const remaining = (_shardsInFlight.get(dir) || 1) - 1;
  if (remaining > 0) _shardsInFlight.set(dir, remaining);
  else _shardsInFlight.delete(dir);
}

/** Is a blob write creating/using `dir` right now? gc.js: a shard a write holds is never rmdir'd. */
function shardWriteInFlight(dir) {
  return _shardsInFlight.has(String(dir));
}

async function _openInShard(dir, tmp) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await fsp.mkdir(dir, { recursive: true });
      return await fsp.open(tmp, 'w', 0o600);
    } catch (error) {
      if (!error || error.code !== 'ENOENT' || attempt >= SHARD_OPEN_ATTEMPTS) throw error; // RETHROW
      /* expected: a GC sweep removed the shard during mkdir or before open -- recreate it */
    }
  }
}

/**
 * Store one blob. The hash is recomputed FIRST — a wrong-hash body stores nothing — and
 * an existing blob is left untouched (`{ stored: false }`), which is what makes a re-push cheap.
 */
async function putBlob(dataDir, hex, buffer, { platform = process.platform, fs: chmodFs } = {}) {
  const clean = _requireHex(hex);
  const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer == null ? '' : buffer);
  if (crypto.createHash('sha256').update(data).digest('hex') !== clean) {
    throw new AgentBundleError('agent_bundle_blob_hash_mismatch', 422);
  }
  const root = storeRoot(dataDir);
  const target = _blobPath(root, clean);
  if (await _exists(target)) return { stored: false };
  const dir = path.dirname(target);
  const tmp = path.join(dir, `.${clean}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  // The sweep must not rmdir `dir` while this write is in it (see `_shardsInFlight`); held across the
  // whole write so the shard cannot vanish between mkdir and the rename that publishes the blob.
  _enterShard(dir);
  try {
    const handle = await _openInShard(dir, tmp);
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    // Chmod, not the bare fsp call. NTFS has only the read-only attribute, and setting it here
    // makes the later delete/replace of this blob fail; chmodPortable is a no-op for a
    // read-only mode on win32.
    chmodPortable(tmp, 0o444, { platform, fs: chmodFs });
    await fsp.rename(tmp, target);
  } catch (error) {
    await _unlinkQuiet(tmp);
    throw error; // RETHROW: a failed write must not look like a stored blob
  } finally {
    _leaveShard(dir);
  }
  return { stored: true };
}

/**
 * Accept a manifest and materialize its tree, then move this hub's pointer.
 *
 * The peer identity is required BEFORE any write: a box keys bundles by the AUTHENTICATED hub
 * (`req.ctmAuth.peerInstanceId`), never by a field in the body, so an unidentified caller cannot
 * create state on this machine.
 *
 * @returns {Promise<{treeHash: string, materialized: boolean}>}
 */
async function putManifest(dataDir, treeHash, manifest, options = {}) {
  // The platform seam for this store's permission writes (a test points it at 'win32').
  const { platform = process.platform, fs: chmodFs } = options;
  const peerRaw = String(options.peerInstanceId == null ? '' : options.peerInstanceId).trim();
  if (!peerRaw) throw new AgentBundleError('agent_bundle_peer_unidentified', 403);
  const peerInstanceId = _requireId(peerRaw);
  const canonical = _requireTreeHash(treeHash);
  const root = storeRoot(dataDir);
  const entries = _normalizeEntries(manifest, canonical.treeHash);

  const missing = new Set();
  for (const entry of entries) {
    if (!(await _exists(_blobPath(root, entry.sha256)))) missing.add(entry.sha256);
  }
  if (missing.size) {
    throw new AgentBundleError('agent_bundle_blobs_missing', 409, { missing: [...missing].sort() });
  }
  // Presence is not enough — the bytes on disk must be the size the manifest declares.
  for (const entry of entries) {
    const stat = await _statOrNull(_blobPath(root, entry.sha256));
    if (stat && stat.size !== entry.size) {
      throw new AgentBundleError('agent_bundle_tree_hash_mismatch', 422);
    }
  }

  await fsp.mkdir(path.join(root, 'trees'), { recursive: true });
  const treeDir = path.join(root, 'trees', canonical.hex);
  const existing = await _statOrNull(treeDir);
  const materialized = existing && existing.isDirectory()
    // re-lock a root a crash between
    // the rename and its chmod left writable — idempotent, and a throw here is a real 500.
    ? (chmodPortable(treeDir, DIR_MODE, { platform, fs: chmodFs }), false)
    : await _materialize(root, canonical.hex, treeDir, entries, { platform, fs: chmodFs });

  // GC needs to know which blobs a tree still needs, so the manifest is copied next to the
  // tree it names (the tree directory is the durable truth; nothing else remembers it). Written
  // when the tree is created AND when it already exists without a copy — a tree materialized before
  // this change picks one up on the hub's next push of the same content.
  const manifestCopy = path.join(root, 'trees', `${canonical.hex}.manifest.json`);
  if (!(await _exists(manifestCopy))) {
    await atomicWriteFile(manifestCopy, JSON.stringify({ schema: 1, treeHash: canonical.treeHash, entries }));
  }

  // The pointer moves even when the tree was already there — it names the hub's CURRENT
  // bundle, not the one that happened to be materialized first.
  await _writeHubPointer(root, peerInstanceId, canonical.treeHash);
  return { treeHash: canonical.treeHash, materialized };
}

/** The hub pointer file this store keys by peer id — one read site for both callers below. */
function _hubPointerPath(root, peerId) {
  return path.join(root, 'hubs', `${peerId}.json`);
}

/**
 * The hub's CURRENT tree pointer for `peerInstanceId`, or null when that hub never pushed
 * (or its pointer is unreadable). Used at create-record time so `sessions/<id>.json` carries the
 * tree that was current then; `resolveSpawnBundle` re-reads the pointer at spawn regardless, so a
 * null here costs nothing.
 *
 * @returns {Promise<string|null>} `sha256:<64 hex>` or null
 */
async function currentHubTree(dataDir, peerInstanceId) {
  const peer = String(peerInstanceId == null ? '' : peerInstanceId).trim();
  if (!ID_RE.test(peer)) return null;
  const pointer = await _readJsonOrNull(_hubPointerPath(storeRoot(dataDir), peer));
  if (!pointer) return null;
  try {
    return _requireTreeHash(pointer.treeHash).treeHash;
  } catch (error) {
    if (error instanceof AgentBundleError) return null;
    throw error; // RETHROW: an unexpected read fault must not be reported as "no pointer"
  }
}

/**
 * Remember which hub started this session, and the tree hash as of that create.
 *
 * `treeHash` may be NULL — that is the honest record for a hub that had not pushed yet at
 * create time (reads the hub's CURRENT pointer at spawn, so the create-time value is
 * bookkeeping). A non-null value is still validated into the canonical `sha256:<hex>` form.
 */
async function recordSessionHub(dataDir, ctmSessionId, hubPeerId, treeHash) {
  const sessionId = _requireId(ctmSessionId);
  const hubPeerIdClean = _requireId(hubPeerId);
  const canonical = treeHash === null || treeHash === undefined || String(treeHash).trim() === ''
    ? null
    : _requireTreeHash(treeHash).treeHash;
  const dir = path.join(storeRoot(dataDir), 'sessions');
  await fsp.mkdir(dir, { recursive: true });
  await atomicWriteFile(
    path.join(dir, `${sessionId}.json`),
    JSON.stringify({ hubPeerId: hubPeerIdClean, createdTreeHash: canonical, at: Date.now() }),
  );
}

/**
 * The pointer -> materialized-tree tail shared by both `resolveSpawnBundle` paths: read
 * `hubs/<hubPeerId>.json`, canonicalize its tree hash, stat `trees/<hex>`. Returns null for every
 * missing/unusable piece (no pointer, a torn pointer, a malformed hash, no tree directory) and
 * rethrows an unexpected read fault. Factored out so the record path and the sole-hub path cannot
 * drift apart (step 4).
 *
 * @returns {Promise<null | {treeDir: string, treeHash: string, hubPeerId: string,
 *   projectRoots: string[]}>}
 */
async function _bundleForHub(root, hubPeerId) {
  const hub = await _readJsonOrNull(_hubPointerPath(root, hubPeerId));
  if (!hub) return null;
  let hex;
  try {
    hex = _requireTreeHash(hub.treeHash).hex;
  } catch (error) {
    if (error instanceof AgentBundleError) return null;
    throw error; // RETHROW: an unexpected read fault must not be reported as "no bundle"
  }
  const treeDir = path.join(root, 'trees', hex);
  const stat = await _statOrNull(treeDir);
  if (!stat || !stat.isDirectory()) return null;
  // Which repo roots this tree carries (`trees/<hex>.manifest.json` is the manifest copy
  // `putManifest` writes beside the tree, and the only durable record of it). An unreadable or
  // missing copy is `[]`: the BASE bundle still applies, and the spawn simply gains no repo add-dir.
  let projectRoots = [];
  try {
    const manifest = await _readJsonOrNull(path.join(root, 'trees', `${hex}.manifest.json`));
    projectRoots = projectRootsOf(manifest && manifest.entries);
  } catch (error) {
    /* expected: an unreadable manifest copy means no repo roots; the base bundle still applies */
    projectRoots = [];
  }
  return { treeDir, treeHash: `sha256:${hex}`, hubPeerId, projectRoots };
}

/**
 * The box's O(1)
 * answer to the hub's ONE question — "is your pointer for me `treeHash`, and is `trees/<hex>` really a
 * directory?".
 *
 * True iff BOTH hold, which is exactly what makes it sound rather than merely fast:
 *  - `hubs/<peer>.json` names precisely this tree (canonical `sha256:<hex>`), and
 *  - `trees/<hex>` is a directory.
 * A hub pointer only ever names a COMPLETE tree (`putManifest` moves it after materialization), and
 * The GC never collects a tree any hub pointer names (gc.js `_referencedTrees`) — so the pointer is
 * the authority for "this box already holds T", not a hub-local record that a hub restart forgets.
 * A box that lost its store, or whose pointer moved, answers false and the hub runs its full push.
 *
 * Read-only by construction: no pointer write, no materialization, no codex-install, no GC. The peer
 * id and the tree hash are validated with the SAME helpers `putManifest` uses, so neither can name a
 * path outside this store and a malformed one is that helper's own `AgentBundleError`.
 *
 * @param {string} dataDir        the CTM data dir (the store root is derived)
 * @param {string} peerInstanceId the AUTHENTICATED hub identity — never a request field
 * @param {string} treeHash       `sha256:<64 hex>` (URL-encoded or raw)
 * @returns {Promise<boolean>}
 */
async function hasHubTree(dataDir, peerInstanceId, treeHash) {
  const peer = _requireId(peerInstanceId);
  const canonical = _requireTreeHash(treeHash);
  const bundle = await _bundleForHub(storeRoot(dataDir), peer);
  return !!bundle && bundle.treeHash === canonical.treeHash;
}

/** The hub pointer names under `<root>/hubs` that are valid peer ids, sorted; the ONE name filter both
 *  hub readers below share. Only `<peer>.json` names whose basename is a valid id count; temp files
 *  (`hubs/.tmp-*`) and anything else are ignored. ENOENT and ENOTDIR (no `hubs/` dir at all, or a
 *  `hubs` that is a file) are the honest "no hub" -> []; any other read fault is RETHROWN for the
 *  caller to REPORT (spawn.js turns it into `agent-bundle-resolve-failed`; the boot Codex install
 *  reports it into `agent-bundle-codex-install`). */
async function _hubPeerIdsAt(root) {
  let names;
  try {
    names = await fsp.readdir(path.join(root, 'hubs'));
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return [];
    throw error; // RETHROW: a store we cannot read is REPORTED, never silently "no hub"
  }
  const peers = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const peer = name.slice(0, -'.json'.length);
    if (!ID_RE.test(peer)) continue;
    peers.push(peer);
  }
  return peers.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Every hub this box holds a
 * `hubs/<peer>.json` pointer for, sorted. The boot Codex install fans out over exactly these hubs —
 * a desktop with no pointer runs nothing new, and a box with several catches up with all of
 * them (unlike `_soleHubPeerId`, which can only answer for a one-hub box).
 *
 * @param {string} dataDir  the CTM data dir (the store root is derived, not passed — the caller has
 *                          no business knowing the layout).
 * @returns {Promise<string[]>}
 */
async function hubPeerIds(dataDir) {
  return _hubPeerIdsAt(storeRoot(dataDir));
}

/**
 * The peer id of the box's ONLY hub, or null. A box with exactly one `hubs/<peer>.json`
 * pointer has exactly one hub, so a session with no `sessions/<id>.json` record (created before the
 * hub sent its peer id, or by a box-local path) is attributed to that hub. Several pointers (or none)
 * stay null — the box cannot guess.
 *
 * Takes the store ROOT (unlike `hubPeerIds`, which takes `dataDir`) and reads through the same filter,
 * so the two readers can never disagree about what a hub pointer is.
 *
 * @returns {Promise<string|null>}
 */
async function _soleHubPeerId(root) {
  const ids = await _hubPeerIdsAt(root);
  return ids.length === 1 ? ids[0] : null;
}

/**
 * The bundle this session should spawn with, read through the hub's CURRENT pointer so a skill
 * edit on the hub applies at the next spawn (the "session overlay", not a snapshot).
 *
 * A `sessions/<id>.json` record still wins when present — resolution follows THAT record's
 * hub pointer only, with no fallback even when the pointer is gone or its tree was GC'd. With no
 * record, the box applies its single hub's bundle when it has exactly one hub pointer
 * (`_soleHubPeerId`); zero or several pointers stay null, so the pre-fix hub-created sessions on a
 * one-hub box (`hubs/ctm-0000-3456-abcdef.json`) get the hub's skills where nothing else could tell them
 * apart from box-local creates.
 *
 * @returns {Promise<null | {treeDir: string, treeHash: string, hubPeerId: string}>}
 */
async function resolveSpawnBundle(dataDir, ctmSessionId) {
  const sessionId = String(ctmSessionId == null ? '' : ctmSessionId).trim();
  if (!ID_RE.test(sessionId)) return null;
  const root = storeRoot(dataDir);
  const session = await _readJsonOrNull(path.join(root, 'sessions', `${sessionId}.json`));
  if (session) {
    const hubPeerId = String(session.hubPeerId == null ? '' : session.hubPeerId).trim();
    if (!ID_RE.test(hubPeerId)) return null;
    // The record wins: no fallback to a sole hub, so 'sess-orphan' / 'sess-gc' keep resolving to null.
    return _bundleForHub(root, hubPeerId);
  }
  // No record: the box's only hub, if it has exactly one.
  const sole = await _soleHubPeerId(root);
  if (!sole) return null;
  return _bundleForHub(root, sole);
}

/**
 * The `sessions/<id>.json` record itself — "was this session created by a hub at
 * all, and which one" — without following the hub's pointer.
 *
 * `resolveSpawnBundle` answers "what should this spawn load" (null covers both "no hub" and "no
 * tree"); this answers "was there ever a hub", which is what tells a tree that vanished (report
 * `agent-bundle-missing`) from a local create (report nothing).
 *
 * ENOENT → null (the honest "no record"); any other read fault is RETHROWN for the caller to REPORT —
 * a bundle read never decides whether a session spawns.
 *
 * @returns {Promise<null | {hubPeerId: string, createdTreeHash: string|null}>}
 */
async function sessionHubRecord(dataDir, ctmSessionId) {
  const sessionId = String(ctmSessionId == null ? '' : ctmSessionId).trim();
  if (!ID_RE.test(sessionId)) return null;
  const record = await _readJsonOrNull(path.join(storeRoot(dataDir), 'sessions', `${sessionId}.json`));
  if (!record) return null;
  const hubPeerId = String(record.hubPeerId == null ? '' : record.hubPeerId).trim();
  if (!ID_RE.test(hubPeerId)) return null;
  let createdTreeHash = null;
  if (record.createdTreeHash !== null && record.createdTreeHash !== undefined) {
    try {
      createdTreeHash = _requireTreeHash(record.createdTreeHash).treeHash;
    } catch (error) {
      if (!(error instanceof AgentBundleError)) throw error; // RETHROW: a real read fault is not "no tree"
      createdTreeHash = null;
    }
  }
  return { hubPeerId, createdTreeHash };
}

module.exports = {
  storeRoot,
  missingBlobs,
  putBlob,
  putManifest,
  recordSessionHub,
  // The hub's current pointer, read at create-record time (a null record is fine — the
  // spawn-time resolver re-reads the pointer itself).
  currentHubTree,
  // Every hub this box serves, for the boot Codex install's fan-out (codex-install.js's
  // scheduleCodexInstallForAllHubsAtBoot). The same name filter as `_soleHubPeerId`.
  hubPeerIds,
  resolveSpawnBundle,
  // The hub's O(1) "do you already hold tree T?" read — `GET /api/agent-bundles/have-tree/<T>`
  // (lib/api/agent-bundles.js). Built on the same pointer→tree tail as `resolveSpawnBundle`.
  hasHubTree,
  // The raw session record, for the "hub-created but no tree" diagnostic.
  sessionHubRecord,
  // The read-only-tree remover, exported so lib/agent-bundle/gc.js removes a tree the same
  // way materialization's own failure path does (chmod 0700 down the tree, then rm -r) instead of
  // growing a second copy of that chmod dance.
  removeTree: _removeTree,
  // The write side of the same coupling — gc.js's blob sweep asks this before it rmdirs a
  // shard, so it can never remove the directory a blob write is using.
  shardWriteInFlight,
  // The box's advertised
  // capability — `GET /api/agent-bundles/capabilities` answers with exactly this object, and the
  // store test pins `prefixes` to the same list `_validateEntryPath` enforces.
  BOX_BUNDLE_CAPABILITIES,
  // The raw prefix list, exported so the store test can assert the advertised capability and the
  // validator's own list are the SAME array (deep-equal), not two lists that happen to agree today.
  PATH_PREFIXES,
  // The sorted unique home-relative roots a manifest's `projects/` entries name.
  projectRootsOf,
  AgentBundleError,
};
