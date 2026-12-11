'use strict';

const crypto = require('node:crypto');

// Dev-role live static reload.
//
// The PRIMARY instance serves an immutable boot snapshot of public/ (see
// lib/boot-static-assets.js): a backend generation serves exactly the bytes
// it booted with, and that invariant must NEVER change. A /ctm-dev
// instance, by contrast, is a throwaway iteration loop — waiting for a full
// restart to see an edited CSS/JS byte is friction with no safety payoff.
//
// resolveStaticBytesSource() is the pure "which bytes do I serve" decision,
// extracted so it is unit-testable without booting the server (no fs, no
// network). The caller does the actual disk read when the result says 'disk'.
//
// Role signal: server.js's canonical `INSTANCE_TAG` const already gates other
// primary-only behavior this same way — process.env.CTM_INSTANCE_TAG is
// reliably exported by dev.sh ('dev-<port>'), unlike DEV_CTM_PORT which is
// not always propagated into the node env. `isPrimaryRole` here should be
// computed by the caller as `INSTANCE_TAG === 'primary'`, matching that
// existing precedent (see server.js's hotkey-daemon startup gate).

/**
 * @param {object} params
 * @param {boolean} params.isPrimaryRole - true when this process serves the primary role.
 * @param {Buffer|null} params.bootEntry - the boot-snapshot bytes for this asset path, or null if unknown to the boot map.
 * @param {{ mtimeMs: number }|null} params.diskStat - fs.stat() result for the on-disk file, or null if the stat failed/file is absent.
 * @param {boolean} params.flag - boolFlag('CTM_STATIC_LIVE_RELOAD', true) — default ON, '0' disables.
 * @param {number} params.bootTimeMs - Date.now() captured when the boot snapshot was taken.
 * @returns {{ source: 'boot' | 'disk' }}
 */
function resolveStaticBytesSource({ isPrimaryRole, bootEntry, diskStat, flag, bootTimeMs }) {
  // Primary role always serves the boot snapshot — this is the invariant
  // and is NOT gated on the flag at all: even flag=true can never move the
  // primary off the boot snapshot.
  if (isPrimaryRole) return { source: 'boot' };
  if (!flag) return { source: 'boot' };
  if (!diskStat || typeof diskStat.mtimeMs !== 'number') return { source: 'boot' };
  if (!Number.isFinite(bootTimeMs)) return { source: 'boot' };
  if (diskStat.mtimeMs > bootTimeMs) return { source: 'disk' };
  // No provider (bootEntry === null) with a disk file that isn't newer than
  // boot is still a 'boot' answer — the caller's boot-map miss becomes the
  // existing 404 path, unchanged.
  return { source: 'boot' };
}

/**
 * ETag/validator identity for the bytes a static response is about to serve.
 *
 * The ETag of a non-HTML asset is keyed to the boot asset-TREE identity
 * (lib/static-asset-etag.js) — one validator for the whole tree, which is
 * correct for epoch coherence (this boot's assets vs a stale client's assets).
 * Under a dev-role live reload, however, the bytes served can be NEWER DISK
 * bytes while the boot identity stays fixed: a browser revalidating with the
 * boot validator would then be answered 304 and keep the stale CSS/JS forever,
 * even though a plain GET returns the new bytes.
 *
 * Two questions must NOT be conflated, or a new file re-opens the bug:
 *  - "may this instance serve non-boot bytes at all?" — the `liveReload` flag
 *    (primary / flag off → no, and the caller never even looks the entry up).
 *  - "are the bytes served the boot-snapshot entry?" — `bootEntry`, which is
 *    null/absent for a path the boot map never had, e.g. a `public/` file
 *    CREATED after this dev instance booted. Such a file is served from disk
 *    and has no boot entry, so answering with the bare boot identity would 304
 *    a browser holding the boot validator — the very bug, for new files.
 *
 * Rules:
 *  - falsy `bootIdentity` → returned unchanged ("no validator at all" today).
 *  - `!liveReload` → `bootIdentity` (primary / flag off, byte-identical ETags).
 *  - `bootEntry` is a Buffer equal to `data` → `bootIdentity`.
 *  - otherwise (changed bytes OR no boot entry) → `<bootIdentity>.<16-hex sha256
 *    of the served bytes>`, which changes whenever the dev iteration changes the
 *    file and is stable for identical bytes.
 *
 * Pure (no fs, no network) so the decision is unit-testable.
 *
 * @param {object} params
 * @param {string} params.bootIdentity - the boot asset-tree identity.
 * @param {boolean} params.liveReload - true when this instance may serve disk bytes rather than the boot snapshot
 *   (non-primary role + CTM_STATIC_LIVE_RELOAD on); false keeps the boot identity unconditionally.
 * @param {Buffer|null|undefined} params.bootEntry - boot-snapshot bytes for this asset path, or null/undefined when the
 *   boot map has no entry for it (a file created after boot).
 * @param {Buffer} params.data - the bytes this response will serve.
 * @returns {string} the identity to key the ETag (and the gzip cache) on.
 */
function staticAssetIdentity({ bootIdentity, liveReload, bootEntry, data }) {
  // A falsy boot identity means "no validator at all" today (computeStaticAssetETag
  // returns null); keep that, rather than minting a suffix-only validator.
  if (!bootIdentity) return bootIdentity;
  // Primary / flag off: the bytes served ARE the boot snapshot, so the boot
  // identity is exactly right and no suffix can ever be needed.
  if (!liveReload) return bootIdentity;
  const isBootBytes = Buffer.isBuffer(bootEntry)
    && (data === bootEntry || (Buffer.isBuffer(data) && bootEntry.equals(data)));
  if (isBootBytes) return bootIdentity;
  const digest = crypto.createHash('sha256').update(data).digest('hex');
  return `${bootIdentity}.${digest.slice(0, 16)}`;
}

module.exports = { resolveStaticBytesSource, staticAssetIdentity };
