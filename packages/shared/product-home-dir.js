'use strict';

// The PRODUCT HOME DIRECTORY -- `<HOME>/.memda` -- created 0700, once, at process boot.
//
// WHY THIS EXISTS. The product home holds the owner's databases, config, provider keys and locks. It
// is a PRIVATE directory and must be 0700. But a home is created implicitly by the FIRST module that
// mkdirs anything under it (`fs.mkdirSync(x, { recursive: true })` with no fixed mode), and under a
// permissive umask (0002, a common developer/GUI default) that first creator leaves `.memda` at 0775,
// group-writable. One such early creator is packages/agent/lib/boot-preflight.js's report writer. (The SQLite
// temp pin, packages/shared/sqlite-tmpdir.js, happens to pass mode 0o700, but the home's mode must not depend on
// which module runs first.) Each boot entry calls this module first, so the home is already present at
// 0700 by the time anything recursive walks it.
//
// WHAT IT DOES. If `<HOME>/.memda` does not exist, create it with mode 0o700 and then chmod it to
// 0o700 explicitly, so the umask cannot widen it. If it already exists, do NOTHING -- no chmod, no
// repair: the directory is the owner's, and a boot must not silently change a mode the owner chose.
//
// HOME RESOLUTION. The same rule the client-config lock uses (packages/agent/lib/client-config-lock): the
// caller's `homeDir`, else `env.HOME` / `env.USERPROFILE`, else `os.homedir()` (HOME is unset under
// launchd, so os.homedir() is the safe floor). The literal `.memda` below is the spelling the lock
// uses today; the legacy spellings live in packages/installer/lib/legacy-names.js, so both stay in step.
//
// NEVER THROWS. This runs on a boot path, so any failure is REPORTED, never raised: it returns
// `{ created: false, error: <code> }` and logs exactly one line that names no path -- the boot keeps
// the behaviour it had before this module existed. Synchronous fs only; it runs once, at boot, before
// the first statement that could create anything under the home.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Dot-prefixed, and the spelling the client-config lock uses (the OSS export renames it to `.memda`).
const PRODUCT_HOME_DIR_NAME = '.memda';
// Owner-only: read/write/traverse for the owner, nothing for group or other.
const PRODUCT_HOME_DIR_MODE = 0o700;

/**
 * Create `<HOME>/.memda` at 0700 if it does not exist yet; otherwise leave it untouched.
 *
 * @param {object} [options]
 * @param {string} [options.homeDir] the home to resolve `.memda` under; when omitted, `env.HOME` /
 *   `env.USERPROFILE` / `os.homedir()` are consulted in that order (the lock's own rule).
 * @param {object} [options.env] the environment to read HOME/USERPROFILE from (process.env by default).
 * @param {object} [options.fsOps] the fs seam (node:fs by default), so a failure path is testable.
 * @param {(message: string) => void} [options.warn] where a failure is reported once (console.warn by
 *   default). The line names no path on purpose.
 * @returns {{ created: boolean, mode?: number, error?: string }}
 */
function ensureProductHomeDir({ homeDir, env, fsOps, warn } = {}) {
  const ops = fsOps || fs;
  const capturedEnv = env || process.env;
  const say = typeof warn === 'function' ? warn : (message) => console.warn(message);

  let home = homeDir;
  if (home === undefined) {
    home = capturedEnv.HOME || capturedEnv.USERPROFILE || os.homedir();
  }

  try {
    if (typeof home !== 'string' || !home) {
      const error = new Error('no home directory to resolve the product home under');
      error.code = 'ENOHOME';
      throw error;
    }
    const dir = path.join(home, PRODUCT_HOME_DIR_NAME);
    // An existing directory is the owner's: never chmod it, never repair it.
    if (ops.existsSync(dir)) return { created: false };
    // `recursive` because HOME itself may be the only ancestor present; the requested mode is stated
    // here and then enforced on the next line, so no umask can widen the home we just created.
    ops.mkdirSync(dir, { recursive: true, mode: PRODUCT_HOME_DIR_MODE });
    ops.chmodSync(dir, PRODUCT_HOME_DIR_MODE);
    return { created: true, mode: PRODUCT_HOME_DIR_MODE };
  } catch (error) {
    // REPORT (not a silent catch): one line, no path, and the boot continues with whatever mode the
    // filesystem gave it. The errno is the whole diagnosis, so nothing else is logged.
    const errno = (error && error.code) || (error && error.errno) || 'ERR';
    say(`[product-home] could not create the product home directory (${errno}); continuing with whatever mode the filesystem gave it`);
    return { created: false, error: String(errno) };
  }
}

module.exports = { ensureProductHomeDir, PRODUCT_HOME_DIR_NAME, PRODUCT_HOME_DIR_MODE };
