'use strict';

// The PROBE DOOR capability files.
//
// Identity by capability file, not argument — the SAME pattern the chrome door uses
// (lib/chrome-door/tokens.js, the in-repo precedent for a stdio shim
// authenticating to CTM). CTM mints ONE 32-byte random token per session at spawn and writes it to
// `<dir>/<sessionId>` (dir 0700, file 0600, tmp + rename). The `ctm-probe-mcp` shim's argv carries
// only the token PATH; the door resolves the calling session from the token, and any identity-shaped
// argument a caller sends is ignored (the token IS the identity).
//
// Why a file and not an argument: argv is world-readable (`ps`) while the token file is 0600 under a
// 0700 directory, so a sibling process — or an agent that can run `ps` — can never lift another
// session's door capability. The token never appears in argv, a log line, or a URL. Even a
// caller that knows `CTM_SESSION_ID` cannot probe as that session: the server resolves the token,
// never the environment ("CTM_SESSION_ID alone is never trusted").
//
// Filesystem discipline (bin/main-thread-lint.js): every call here is `fs.promises` — nothing in this
// module does a synchronous filesystem call, because `resolve()` is reached on the request path of
// every door call (lib/api/lane-probe.js).
//
// The owner-only primitives come from the PLATFORM SEAM (packages/shared/platform/), never from a literal here
// (lint/platform-seam.config.json patterns 6 and 19; the ctm area sits at its ceiling): `secureFs`
// owns the 0700 root and publishes the 0600 file mode, and `writeFileAtomic` owns the atomic
// tmp-write-then-rename. This module spells no mode literal and calls no rename of its own.
//
// Everything is injectable (`createProbeTokenStore({ dir, fs, randomBytes, platform })`), so a test
// drives a real mkdtemp directory with the real fs and never a shared CTM data dir.

const path = require('node:path');
const crypto = require('node:crypto');

const secureFs = require('@memda/shared/platform/secure-fs.js');
const { writeFileAtomic } = require('@memda/shared/platform/fs-replace.js');

// The session id is a path segment, so it must be a name no `..`/`/` can escape. CTM session ids are
// uuids; the class is deliberately the same one the chrome door accepts.
const SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

// 32 random bytes, base64url — the file's whole content is the token.
const TOKEN_BYTES = 32;

// The per-session token directory, beside the chrome door's own. The chrome door keeps its
// files under `<dataDir>/chrome-door/tokens`; the probe door mirrors that layout under its own
// subtree, so a data-dir listing names the two door families without a second convention.
const TOKENS_DIR_REL = path.join('lane-probe', 'tokens');
// The 0600 file mode is the seam's own published constant, so no raw mode literal appears here. The
// 0700 directory mode is applied inside `secureFs.ensurePrivateRoot` (POSIX mkdir/chmod, Windows
// icacls), which is why this module exports no directory-mode constant.
const FILE_MODE = secureFs.OWNER_FILE_MODE;

/** Constant-time equality over two equal-length strings, via fixed-width SHA-256 digests. */
function equalToken(left, right) {
  const a = crypto.createHash('sha256').update(String(left)).digest();
  const b = crypto.createHash('sha256').update(String(right)).digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * @param {{ dir?: string, dataDir?: string, fs?: object, randomBytes?: (n: number) => Buffer, platform?: string }} deps
 *   `dir` is the token directory itself (tests pass a mkdtemp); when absent it is derived as
 *   `<dataDir>/lane-probe/tokens` (`dataDir` defaults to CTM's own data dir). `fs` is a
 *   `node:fs`-shaped module (its `.promises` is used, and it is handed to the platform seam);
 *   `randomBytes` defaults to `crypto.randomBytes`; `platform` defaults to `process.platform`.
 */
function createProbeTokenStore({ dir, dataDir, fs = require('node:fs'), randomBytes, platform = process.platform } = {}) {
  const fsp = (fs && fs.promises) || fs;
  const nextBytes = typeof randomBytes === 'function' ? randomBytes : (n) => crypto.randomBytes(n);
  const tokenDir = String(
    dir !== undefined
      ? dir
      : path.join(dataDir !== undefined ? dataDir : require('../data-dir').getDataDir(), TOKENS_DIR_REL),
  );
  // The whole token table, keyed by session id. Read off the directory LAZILY (first `resolve`) and
  // rebuilt whenever a lookup misses, so a `mint`/`revoke` done by another process on the same dir is
  // picked up without this process caching a stale answer for ever.
  let index = null;

  /** The session id as this store's one path segment, or a throw (never a path traversal). */
  function assertSessionId(sessionId) {
    const id = String(sessionId == null ? '' : sessionId);
    if (!SESSION_ID_RE.test(id)) {
      throw Object.assign(new Error(`invalid lane-probe session id: ${JSON.stringify(id)}`), { code: 'probe_token_invalid' });
    }
    return id;
  }

  function pathFor(sessionId) {
    return path.join(tokenDir, assertSessionId(sessionId));
  }

  async function listNames() {
    try {
      const names = await fsp.readdir(tokenDir);
      return names.filter((name) => SESSION_ID_RE.test(name));
    } catch (error) {
      // expected: no tokens directory yet (or one another process is mid-creating) ⇒ no tokens
      if (error && error.code === 'ENOENT') return [];
      // REPORT: an unreadable tokens dir is not "no tokens" for a caller that already asked for one —
      // the caller sees the miss and the door answers `probe_token_invalid`.
      console.warn(`[lane-probe] token dir unreadable (${tokenDir}): ${error && error.message ? error.message : error}`);
      return [];
    }
  }

  /** (Re)build the lazy index from the directory. A file that vanished mid-read keeps no row. */
  async function buildIndex() {
    const next = new Map();
    for (const name of await listNames()) {
      try {
        const token = String(await fsp.readFile(path.join(tokenDir, name), 'utf8')).trim();
        if (token) next.set(name, token);
      } catch {
        // expected: the file was revoked between readdir and read — it has no token to match
      }
    }
    index = next;
    return next;
  }

  /**
   * Mint (or re-use) this session's token file. Idempotent — an existing file is returned as-is, so a
   * resume never rotates a token a running shim already holds.
   *
   * @returns {Promise<{ token: string|null, file: string }>} `token` is the file's content (null when
   *   an existing file could hold no token — a rotation is then the caller's business).
   */
  async function mint(sessionId) {
    const id = assertSessionId(sessionId);
    const file = path.join(tokenDir, id);
    let existing = null;
    try {
      existing = String(await fsp.readFile(file, 'utf8')).trim();
    } catch (error) {
      // RETHROW anything that is not a plain "no file yet": an unreadable token file is a real fault,
      // and answering `{ file }` for it would hand the shim a path it cannot read.
      if (!error || error.code !== 'ENOENT') throw error;
    }
    if (existing) {
      if (index) index.set(id, existing);
      return { token: existing, file };
    }
    // The 0700 directory and the 0600 file are the platform seam's job (packages/shared/platform/):
    // `ensurePrivateRoot` creates/chmods the directory owner-only on POSIX and applies the icacls
    // recipe on Windows, and `writeFileAtomic` writes the token to a temp file in the SAME directory
    // and renames it over the target, so a reader (this process or the shim) sees either no file or
    // the complete token, never a half-written one.
    await secureFs.ensurePrivateRoot(tokenDir, { platform, fs });
    const token = nextBytes(TOKEN_BYTES).toString('base64url');
    await writeFileAtomic(file, `${token}\n`, { mode: FILE_MODE, platform, fs });
    if (index) index.set(id, token);
    return { token, file };
  }

  /**
   * The calling session for `token`, or null. Constant time in the number of live sessions (every row
   * is compared), and a MISS rebuilds the index once so a token minted by another process on this dir
   * is found without a restart.
   *
   * @returns {Promise<string|null>}
   */
  async function resolve(token) {
    const wanted = String(token == null ? '' : token);
    if (!wanted) return null; // a missing header is never matched by an empty stored value
    if (!index) await buildIndex();
    let found = '';
    for (const [sessionId, stored] of index) {
      if (equalToken(stored, wanted)) found = sessionId;
    }
    if (found) return found;
    // The miss path: another process may have minted/revoked since this index was built.
    await buildIndex();
    for (const [sessionId, stored] of index) {
      if (equalToken(stored, wanted)) found = sessionId;
    }
    return found || null;
  }

  /** The session ended — its capability file goes away. */
  async function revoke(sessionId) {
    const id = assertSessionId(sessionId);
    if (index) index.delete(id);
    try {
      await fsp.unlink(path.join(tokenDir, id));
      return true;
    } catch (error) {
      if (error && error.code === 'ENOENT') return false;
      throw error;
    }
  }

  return { mint, resolve, revoke, pathFor, dir: tokenDir, SESSION_ID_RE };
}

/**
 * The process-wide store, built lazily from CTM's own data dir. Same memo shape as the chrome door's
 * `chromeTokenStore`: production builds it once, a test resets it.
 */
let _defaultStore = null;

function probeTokenStore(deps) {
  if (deps && deps.tokenStore) return deps.tokenStore;
  if (!_defaultStore) {
    _defaultStore = createProbeTokenStore({
      dir: deps && deps.dir,
      dataDir: deps && deps.dataDir,
      fs: deps && deps.fs,
      randomBytes: deps && deps.randomBytes,
    });
  }
  return _defaultStore;
}

/** Reset the memoized store (tests only — the production process builds it once). */
function _resetProbeTokenStoreForTests() {
  _defaultStore = null;
}

/** Mint this session's probe token file through the process-wide store. */
function mintProbeToken(sessionId) {
  return probeTokenStore().mint(sessionId);
}

/** The calling session for `token`, or null, through the process-wide store. */
function resolveProbeToken(token) {
  return probeTokenStore().resolve(token);
}

module.exports = {
  createProbeTokenStore,
  probeTokenStore,
  _resetProbeTokenStoreForTests,
  mintProbeToken,
  resolveProbeToken,
  equalToken,
  SESSION_ID_RE,
  TOKEN_BYTES,
  TOKENS_DIR_REL,
  FILE_MODE,
};
