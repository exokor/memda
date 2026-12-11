'use strict';

// lib/reach-test-dir-guard.js — the ONE test-hermeticity refusal for the reach stores.
//
// Introduced this refusal in
// `lib/reach-links.js`; extracted it here verbatim, because `lib/reach-grants.js`
// resolves its data dir the same lazy way (`_dir()` → an explicit `dataDir`, else `CTM_DATA_DIR`,
// else `MEMDA_DATA_DIR`, else the user's real data home) and had NO guard at all — so a grant write
// queued while a test's `CTM_DATA_DIR` named a temp dir re-resolved onto the live data home, silently,
// exactly as the links store did. Two copies of a rule drift; there is one copy.
//
// in a test process (`NODE_TEST_CONTEXT`, stamped by node's own `--test` runner into every test
// child, OR a `*.test.js` entry point — see `isTestProcess`) a store may only persist UNDER
// `os.tmpdir()`. Anything else throws `test_data_dir_refused` at the call, loudly, instead of writing
// into live state. A non-test process (the daemon) is never constrained, and a store inside
// `os.tmpdir()` persists exactly as before.
//
// Leaf module: `node:path` + `node:os` only. No filesystem call — the guard adds nothing to the
// stores' write paths (main-thread-lint).

const os = require('node:os');
const path = require('node:path');

const TEST_DATA_DIR_REFUSED = 'test_data_dir_refused';

/**
 * The tmp roots a test write may land under: `os.tmpdir()` resolved, plus its macOS `/private`
 * twin (`/var/folders...` and `/private/var/folders...` name the same dir). Pure string work, so
 * the guard adds no synchronous filesystem call to the store's write path (main-thread-lint).
 */
function _tmpRoots() {
  const tmp = path.resolve(os.tmpdir());
  const roots = [tmp];
  if (tmp.startsWith('/private/')) roots.push(tmp.slice('/private'.length));
  else roots.push(`/private${tmp}`);
  return roots;
}

/** Is `dir` a tmp root itself or inside one? */
function isUnderTmp(dir) {
  const target = path.resolve(String(dir || ''));
  return _tmpRoots().some((tmp) => {
    // Fail closed on a degenerate tmp root: a filesystem root can never bless a write.
    if (tmp === path.parse(tmp).root) return false;
    return target === tmp || target.startsWith(tmp.endsWith(path.sep) ? tmp : `${tmp}${path.sep}`);
  });
}

/**
 * Is THIS process a test process? `NODE_TEST_CONTEXT` is stamped by node's own `--test`
 * runner into every test child — but it is the RUNNER that stamps it, so a test FILE run directly
 * (`node tests/<file>.test.js`, no `--test`) gets none. The refusal therefore returned null for
 * exactly that run, and the leaked fixture's queued write re-resolved onto the machine's REAL data
 * home: that is how a box fixture row (the `tests/reach-links-known-peer.test.js` fixture, carrying
 * its `POOL_TOKEN`) reached the live `<dataDir>/reach/links.json`. The second signal closes it: a
 * `*.test.js`
 * process entry point is a test process whatever launched it, which is also what such a run reports.
 *
 * The daemon (`node …/server.js`) matches neither signal, so daemon behaviour is unchanged.
 */
function isTestProcess() {
  if (process.env.NODE_TEST_CONTEXT) return true;
  if (/\.test\.[cm]?js$/.test(String(process.argv[1] || ''))) return true;
  try {
    return !!require.main && /\.test\.[cm]?js$/.test(String(require.main.filename || ''));
  } catch {
    return false; // expected: no main module (a REPL or an embedder) is not a test process
  }
}

/**
 * the refusal for this dir, or `null` when the write is allowed. Only a TEST process is
 * constrained — the daemon's writes are never affected (see `isTestProcess`).
 *
 * `label`/`what`/`store` let each store keep its own wording ("reach-links: refusing to persist links
 * …"), so the extraction changed no message a reader (or a log grep) sees.
 */
function refusalFor(dir, { label = 'reach-links', what = 'links', store = 'a reach link store' } = {}) {
  if (!isTestProcess()) return null;
  if (isUnderTmp(dir)) return null;
  const error = new Error(
    `${label}: refusing to persist ${what} under ${dir} (outside ${os.tmpdir()}) in a test process — a test process may only write ${store} under os.tmpdir() [${TEST_DATA_DIR_REFUSED}]`,
  );
  error.code = TEST_DATA_DIR_REFUSED;
  return error;
}

module.exports = {
  TEST_DATA_DIR_REFUSED,
  isTestProcess,
  isUnderTmp,
  refusalFor,
};
