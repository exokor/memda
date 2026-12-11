'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createClassicBootCapture } = require('./classic-static-capture');
const { hasClassicEntryMarker, parseClassicEntry } = require('./classic-script-asset');

// (packages/ctm/):
// the boot snapshot no longer retains every byte of `public/`.
//   - (EVERY profile): `*.map` files are never retained; they are stat-checked and read
//     from disk per request. A debug map is only ever fetched by devtools, never on the boot path.
//   - (SMALL profile only — `lazyDynamic`): only the boot-classic capture set (the typed
//     entries and their declared members) is retained; every other file is stat-checked and read
//     per request. The standard profile keeps today's full snapshot: shrinking caches or
//     adding per-request latency on development machines is forbidden.
// The boot-snapshot GUARANTEE is unchanged: `{size, mtimeMs}` is recorded for EVERY regular file
// at boot, and a lazy file whose stat has since moved is refused with 503 `restart_required`
// rather than served, so the bytes a client sees are still the bytes present at boot.
const LAZY_ASSET_LRU_MAX_BYTES = 4 * 1024 * 1024;
const RESTART_REQUIRED = Object.freeze({ status: 503, error: 'restart_required' });
const NOT_FOUND = Object.freeze({ status: 404 });

function isMapAsset(key) {
  return key.endsWith('.map');
}

// The boot-classic capture set: every typed entry plus the members an entry declares. Members
// carry no marker of their own, so they can only be named by parsing the entry — which may
// legitimately fail (the classic capture surfaces that failure at readiness, never at boot), so a
// parse failure retains just the entry and lets classicReady report the refusal.
function classicCaptureUrls(entries) {
  const urls = new Set();
  for (const [key, bytes] of entries) {
    urls.add(key);
    let descriptor = null;
    try {
      descriptor = parseClassicEntry(bytes, { requestPath: key });
    } catch {
      // expected: a malformed typed entry is reported by createClassicBootCapture.qualify(),
      // not by snapshot construction; retain the entry alone.
    }
    if (descriptor) for (const member of descriptor.members) urls.add(member.url);
  }
  return urls;
}

// The user's `public/` overlay. A READ-ONLY drop-in directory
// under the data dir — `path.join(getDataDir(), 'public-overlay')` — so it lives
// OUTSIDE the release tree, which a `create-memda update` rotates by moving the
// `current` pointer to a new `releases/<id>`. One directory name, one join, resolved
// here so the boot site and its test share one truth.
const PUBLIC_OVERLAY_DIR_NAME = 'public-overlay';

function resolvePublicOverlayRoot(dataDir) {
  return path.join(path.resolve(dataDir), PUBLIC_OVERLAY_DIR_NAME);
}

/**
 * The static-asset validator identity for this boot (the overlay must be
 * REPRESENTED in the validator, or a browser that cached the release css/js revalidates to 304 and
 * keeps the old bytes while the overlay serves new ones).
 *
 * With NO overlay file this returns `releaseIdentity` VERBATIM — byte-identical to the pre-overlay
 * behaviour, so nothing changes for a user who has no overlay and no existing client is
 * invalidated. With any overlay file present it is a sha256 over both tree identities, so the
 * validator (and every ETag / `?v=` immutable token / gzip-cache key derived from it) moves when
 * the release tree OR the overlay changes.
 *
 * @param {string} releaseIdentity `snapshotStaticTree(releasePublic).identity`.
 * @param {{ identity?: string, size?: number }|null} overlayTree the boot overlay snapshot (null/absent ⇒ no overlay).
 * @returns {string} the identity to key static validators on.
 */
function resolveStaticAssetIdentity(releaseIdentity, overlayTree) {
  const overlaySize = overlayTree && Number.isFinite(overlayTree.size) ? overlayTree.size : 0;
  if (overlaySize < 1) return releaseIdentity;
  const overlayIdentity = typeof overlayTree.identity === 'string' ? overlayTree.identity : '';
  return crypto.createHash('sha256')
    .update(`${releaseIdentity}\0overlay\0${overlayIdentity}`)
    .digest('hex');
}

/**
 * Snapshot a static tree into an immutable pathname-to-buffer map.
 *
 * @param {string} rootDir directory to snapshot.
 * @param {{ optionalRoot?: boolean, lazyDynamic?: boolean }} [options]
 *   `optionalRoot: true` makes an ABSENT root an empty tree instead of a throw. The user
 *   `public/` overlay needs it: its presence IS the switch (no flag), and a missing overlay
 *   directory must never fail boot. The release `public/` tree keeps the default (false) — a
 *   missing release directory is a broken checkout and must stay loud. Only the root's own ENOENT
 *   is tolerated; an ENOENT under it (a file removed mid-scan) still throws rather than publishing
 *   a silently partial tree.
 *   `lazyDynamic: true` (the small profile) retains only the boot-classic capture set; the
 *   other files are stat-checked and read per request through `resolveAsset`. Every profile still
 *   excludes `*.map` from retention and records `{size, mtimeMs}` for every file.
 */
function snapshotStaticTree(rootDir, { optionalRoot = false, lazyDynamic = false } = {}) {
  const root = path.resolve(rootDir);
  const files = new Map();
  const stats = new Map();
  const allPaths = [];
  // Typed (boot-classic) markers seen in the tree. Named apart from the `entries` readdir result
  // inside `visit()` so the ledgered readdirSync site keeps its exemption key.
  const markedEntries = new Map();
  const hash = crypto.createHash('sha256');

  function visit(dir) {
    // eslint-disable-next-line ctm/no-main-sync -- ledger:MT-BOOT-STATIC-ASSET-SNAPSHOT
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => (a.name === b.name ? 0 : (a.name < b.name ? -1 : 1)));
    for (const entry of entries) {
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(absolute);
        continue;
      }
      if (!entry.isFile()) continue;
      const relative = path.relative(root, absolute).split(path.sep).join('/');
      const key = '/' + relative;
      // eslint-disable-next-line ctm/no-main-sync -- ledger:MT-BOOT-STATIC-ASSET-SNAPSHOT
      const bytes = fs.readFileSync(absolute);
      // eslint-disable-next-line ctm/no-main-sync -- ledger:MT-BOOT-STATIC-ASSET-SNAPSHOT
      const stat = fs.statSync(absolute);
      stats.set(key, Object.freeze({ size: stat.size, mtimeMs: stat.mtimeMs }));
      allPaths.push(key);
      hash.update(key);
      hash.update('\0');
      hash.update(String(bytes.length));
      hash.update('\0');
      hash.update(bytes);
      hash.update('\0');
      // The identity stays a content hash over EVERY regular file, `*.map` included, so it keeps
      // its current meaning and stays consistent with computeStaticTreeIdentity (the disk-identity
      // advisory comparison). Only RETENTION is trimmed.
      if (isMapAsset(key)) continue;
      if (hasClassicEntryMarker(bytes)) markedEntries.set(key, bytes);
      if (!lazyDynamic) files.set(key, bytes);
    }
  }

  try {
    visit(root);
  } catch (error) {
    if (!optionalRoot || error?.code !== 'ENOENT' || error?.path !== root) throw error;
  }

  if (lazyDynamic) {
    for (const url of classicCaptureUrls(markedEntries)) {
      if (files.has(url)) continue;
      const absolute = path.join(root, url.slice(1));
      try {
        // eslint-disable-next-line ctm/no-main-sync -- ledger:MT-BOOT-STATIC-ASSET-SNAPSHOT
        files.set(url, fs.readFileSync(absolute));
      } catch {
        // expected: the member is unreadable/absent; createClassicBootCapture.qualify() refuses
        // readiness for it (BC-MISSING/BC-READ), so boot never publishes a partial capture.
      }
    }
  }

  const identity = hash.digest('hex');
  const paths = Object.freeze(allPaths.slice());
  const snapshotPaths = Object.freeze(Array.from(files.keys()));

  // The per-request byte LRU for non-retained files. A bare Map is insertion-ordered, so
  // re-inserting a hit moves it to the most-recent end; eviction drops the oldest entries until the
  // total fits the budget. A single file larger than the whole budget is served but never cached.
  const lru = new Map();
  let lruBytes = 0;
  function lruGet(key) {
    const value = lru.get(key);
    if (!value) return null;
    lru.delete(key);
    lru.set(key, value);
    return value;
  }
  function lruSet(key, bytes) {
    if (bytes.length > LAZY_ASSET_LRU_MAX_BYTES) return;
    if (lru.has(key)) {
      lruBytes -= lru.get(key).length;
      lru.delete(key);
    }
    lru.set(key, bytes);
    lruBytes += bytes.length;
    for (const [oldestKey, oldest] of lru) {
      if (lruBytes <= LAZY_ASSET_LRU_MAX_BYTES) break;
      lru.delete(oldestKey);
      lruBytes -= oldest.length;
    }
  }

  function normalizeRequestPath(requestPath) {
    const raw = String(requestPath || '');
    if (!raw.startsWith('/') || raw.includes('\0')) return null;
    const normalized = path.posix.normalize(raw);
    if (normalized !== raw || normalized.split('/').includes('..')) return null;
    return normalized;
  }

  // Start physical classic qualification during construction. Requests only
  // await this one cached outcome; ordinary get()/identity stay synchronous.
  const classic = createClassicBootCapture({ publicRoot: root, files, identity });
  return Object.freeze({
    identity,
    classicReady: classic.classicReady,
    get classicIdentity() { return classic.classicIdentity; },
    classicPaths: classic.classicPaths,
    hasClassicEntry: classic.hasClassicEntry,
    getClassicMetadata: classic.getClassicMetadata,
    getClassic: classic.getClassic,
    paths,
    // introspection: the retained keys (what actually sits in memory), the boot stat
    // record for every file, and the LRU's current byte occupancy.
    snapshotPaths,
    stats,
    size: paths.length,
    snapshotSize: snapshotPaths.length,
    lruMaxBytes: LAZY_ASSET_LRU_MAX_BYTES,
    lruBytes: () => lruBytes,
    /**
     * The synchronous accessor every existing consumer already uses
     * (server/parts/11-authorize-ws.js, server/init/12.js, server/init/14.js).
     *
     * It is a pure MEMORY read: a RETAINED file is an in-memory copy, and a NON-retained file
     * (`*.map` on every profile; every non-classic file on the small profile) returns null. It
     * never touches the filesystem — CTM's main thread is the request event loop, so no sync disk
     * I/O may run here. A caller that can be handed a non-retained path at request time must use
     * the async `resolveAsset()` below instead.
     */
    get(requestPath) {
      const normalized = normalizeRequestPath(requestPath);
      if (normalized === null) return null;
      const retained = files.get(normalized);
      return retained ? Buffer.from(retained) : null;
    },
    /**
     * Resolver for a file the boot map does not retain (`*.map` on every profile; every
     * non-classic file on the small profile). The bytes are read with ASYNC `fs.promises` through
     * the 4 MB LRU, but ONLY when the file's `{size, mtimeMs}` still equals the boot record — the
     * boot-snapshot guarantee. A moved file is refused with 503 `restart_required` so nothing newer
     * than boot is ever served without a restart. A retained file resolves from memory.
     *
     * This is the HTTP-shaped contract the static route consumes
     * (server/init/14.js `resolveLazyStaticAsset` -> lib/api/static.js), which writes
     * `{status, error}` (503 `restart_required`) when `status !== 200`.
     *
     * @param {string} requestPath the normalized public URL.
     * @returns {Promise<{status:200,data:Buffer}|{status:404}|{status:503,error:string}>}
     */
    async resolveAsset(requestPath) {
      const normalized = normalizeRequestPath(requestPath);
      if (normalized === null) return NOT_FOUND;
      const retained = files.get(normalized);
      if (retained) return { status: 200, data: Buffer.from(retained) };
      const boot = stats.get(normalized);
      if (!boot) return NOT_FOUND;
      const absolute = path.join(root, normalized);
      let stat = null;
      try {
        stat = await fs.promises.stat(absolute);
      } catch {
        return NOT_FOUND; // expected: the file was removed after boot.
      }
      if (!stat.isFile() || stat.size !== boot.size || stat.mtimeMs !== boot.mtimeMs) {
        return RESTART_REQUIRED;
      }
      const cached = lruGet(normalized);
      if (cached) return { status: 200, data: Buffer.from(cached) };
      let bytes = null;
      try {
        bytes = await fs.promises.readFile(absolute);
      } catch {
        return NOT_FOUND; // expected: the file was removed between stat and read.
      }
      if (bytes.length !== boot.size) return RESTART_REQUIRED; // changed on the read boundary.
      lruSet(normalized, bytes);
      return { status: 200, data: Buffer.from(bytes) };
    },
  });
}

async function computeStaticTreeIdentity(rootDir, fsPromises = fs.promises) {
  const root = path.resolve(rootDir);
  const hash = crypto.createHash('sha256');

  async function visit(dir) {
    const entries = (await fsPromises.readdir(dir, { withFileTypes: true }))
      .sort((a, b) => (a.name === b.name ? 0 : (a.name < b.name ? -1 : 1)));
    for (const entry of entries) {
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await visit(absolute);
        continue;
      }
      if (!entry.isFile()) continue;
      const relative = path.relative(root, absolute).split(path.sep).join('/');
      const key = '/' + relative;
      const bytes = await fsPromises.readFile(absolute);
      hash.update(key);
      hash.update('\0');
      hash.update(String(bytes.length));
      hash.update('\0');
      hash.update(bytes);
      hash.update('\0');
    }
  }

  await visit(root);
  return hash.digest('hex');
}

module.exports = {
  snapshotStaticTree,
  computeStaticTreeIdentity,
  resolvePublicOverlayRoot,
  resolveStaticAssetIdentity,
  PUBLIC_OVERLAY_DIR_NAME,
};
