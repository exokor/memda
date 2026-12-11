'use strict';

// The chrome-door capability files.
//
// Identity by capability file, not argument. CTM mints ONE 32-byte random token per session at
// spawn and writes it to `<dataDir>/chrome-door/tokens/<ctmSessionId>` (dir 0700, file 0600, tmp +
// rename). The stdio shim's argv carries only the PATH; the door resolves the calling session from the
// token, and any `session` argument a caller sends is ignored (the token IS the identity).
//
// Why a file and not an argument: argv is world-readable (`ps`) on this box while the token file is
// 0600 under a 0700 directory, so a sibling process — or an agent that can run `ps` — can never lift
// another session's door capability. The token never appears in argv, in a log line, or in a URL.
//
// Filesystem discipline (bin/main-thread-lint.js): every call here is `fs.promises` — nothing in this
// module does a synchronous filesystem call, because `resolve()` is reached on the request path of
// every door call (lib/api/chrome-door.js).
//
// Everything is injectable (`createTokenStore({ dataDir, fs, randomBytes })`), so the integration test
// drives a real mkdtemp directory with the real fs and never a shared CTM data dir.

const path = require('node:path');
const crypto = require('node:crypto');

// The session id is a path segment, so it must be a name no `..`/`/` can escape.
// CTM session ids are uuids; the class is deliberately the same one the browser host API accepts.
const SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

// 32 random bytes, base64url — the file's whole content is the token.
const TOKEN_BYTES = 32;

const TOKENS_DIR_REL = path.join('chrome-door', 'tokens');
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

/** Constant-time equality over two equal-length strings, via fixed-width SHA-256 digests. */
function equalToken(left, right) {
  const a = crypto.createHash('sha256').update(String(left)).digest();
  const b = crypto.createHash('sha256').update(String(right)).digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * @param {{ dataDir: string, fs?: object, randomBytes?: (n: number) => Buffer }} deps
 *   `dataDir` is CTM's data dir (`lib/data-dir.js#getDataDir()`); the store owns
 *   `<dataDir>/chrome-door/tokens/`. `fs` is a `node:fs`-shaped module (its `.promises` is used);
 *   `randomBytes` defaults to `crypto.randomBytes`.
 */
function createTokenStore({ dataDir, fs = require('node:fs'), randomBytes } = {}) {
  const fsp = (fs && fs.promises) || fs;
  const nextBytes = typeof randomBytes === 'function' ? randomBytes : (n) => crypto.randomBytes(n);
  const dir = path.join(String(dataDir || ''), TOKENS_DIR_REL);
  // The whole token table, keyed by session id. Read off the directory LAZILY (first `resolve`) and
  // rebuilt whenever a lookup misses, so a `revoke`/`ensure` done by another process on the same data
  // dir is picked up without this process caching a stale answer forever.
  let index = null;

  /** The session id as this store's one path segment, or a throw (never a path traversal). */
  function assertSessionId(sessionId) {
    const id = String(sessionId == null ? '' : sessionId);
    if (!SESSION_ID_RE.test(id)) {
      throw Object.assign(new Error(`invalid chrome-door session id: ${JSON.stringify(id)}`), { code: 'chrome_token_invalid' });
    }
    return id;
  }

  function pathFor(sessionId) {
    return path.join(dir, assertSessionId(sessionId));
  }

  async function listNames() {
    try {
      const names = await fsp.readdir(dir);
      return names.filter((name) => SESSION_ID_RE.test(name));
    } catch (error) {
      // expected: no tokens directory yet (or one another process is mid-creating) ⇒ no tokens
      if (error && error.code === 'ENOENT') return [];
      // REPORT: an unreadable tokens dir is not "no tokens" for a caller that already asked for one —
      // the caller sees the miss and the door answers `chrome_token_invalid`.
      console.warn(`[chrome-door] token dir unreadable (${dir}): ${error && error.message ? error.message : error}`);
      return [];
    }
  }

  /** (Re)build the lazy index from the directory. A file that vanished mid-read keeps no row. */
  async function buildIndex() {
    const next = new Map();
    for (const name of await listNames()) {
      try {
        const token = String(await fsp.readFile(path.join(dir, name), 'utf8')).trim();
        if (token) next.set(name, token);
      } catch {
        // expected: the file was revoked between readdir and read — it has no token to match
      }
    }
    index = next;
    return next;
  }

  /**
   * Mint (or re-use) this session's token file. Idempotent — an existing file is returned as-is,
   * so a resume never rotates a token a running shim already holds.
   *
   * @returns {Promise<{path: string}>}
   */
  async function ensure(sessionId) {
    const id = assertSessionId(sessionId);
    const file = path.join(dir, id);
    let existing = null;
    try {
      existing = String(await fsp.readFile(file, 'utf8')).trim();
    } catch (error) {
      // RETHROW anything that is not a plain "no file yet": an unreadable token file is a real fault,
      // and answering `{ path }` for it would hand the shim a path it cannot read.
      if (!error || error.code !== 'ENOENT') throw error;
    }
    if (existing) {
      if (index) index.set(id, existing);
      return { path: file };
    }
    // 0700/0600 are the modes used here. mkdir/open honour the restrictive mode but a permissive
    // umask can only REMOVE bits, never add them, so the explicit chmod is belt-and-braces for a
    // pre-existing dir that was created with the wrong mode.
    await fsp.mkdir(dir, { recursive: true, mode: DIR_MODE });
    try { await fsp.chmod(dir, DIR_MODE); } catch { /* expected: a filesystem that refuses chmod still has the mode */ }
    const token = nextBytes(TOKEN_BYTES).toString('base64url');
    // tmp + rename in the SAME directory: a reader (this process or the shim) sees either no file or
    // the complete token, never a half-written one.
    const tmp = path.join(dir, `.${id}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`);
    try {
      await fsp.writeFile(tmp, `${token}\n`, { mode: FILE_MODE });
      try { await fsp.chmod(tmp, FILE_MODE); } catch { /* expected: mode already set by writeFile */ }
      await fsp.rename(tmp, file);
    } catch (error) {
      try { await fsp.unlink(tmp); } catch { /* expected: the temp file may never have been created */ }
      throw error;
    }
    if (index) index.set(id, token);
    return { path: file };
  }

  /**
   * The calling session for `token`, or null. Constant time in the number of live
   * sessions (every row is compared), and a MISS rebuilds the index once so a token minted by another
   * process on this data dir is found without a restart.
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

  /** The session ended — its capability file goes away (deleted at end of life). */
  async function revoke(sessionId) {
    const id = assertSessionId(sessionId);
    if (index) index.delete(id);
    try {
      await fsp.unlink(path.join(dir, id));
      return true;
    } catch (error) {
      if (error && error.code === 'ENOENT') return false;
      throw error;
    }
  }

  return { ensure, resolve, revoke, pathFor, dir, SESSION_ID_RE };
}

/**
 * The process-wide store, built from CTM's own data dir. Same memo shape as the other singletons
 * (`lib/hub-bridge-ops.js#chromeExecutorFor`): production builds it once, a test resets it.
 */
let _defaultStore = null;

function chromeTokenStore(deps) {
  if (deps && deps.tokenStore) return deps.tokenStore;
  if (!_defaultStore) {
    _defaultStore = createTokenStore({
      dataDir: deps && deps.dataDir !== undefined ? deps.dataDir : require('../data-dir').getDataDir(),
      fs: deps && deps.fs,
      randomBytes: deps && deps.randomBytes,
    });
  }
  return _defaultStore;
}

/** Reset the memoized store (tests only — the production process builds it once). */
function _resetChromeTokenStoreForTests() {
  _defaultStore = null;
}

module.exports = {
  createTokenStore,
  chromeTokenStore,
  _resetChromeTokenStoreForTests,
  equalToken,
  SESSION_ID_RE,
  TOKEN_BYTES,
  TOKENS_DIR_REL,
  DIR_MODE,
  FILE_MODE,
};
