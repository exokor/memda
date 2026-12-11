'use strict';

// The ASYNC reader of the TARGET's publish policy — `loadTargetLandingConfig(cwd).publish`, read
// through a short-lived `node -e` child instead of on the caller's thread.
//
// WHY A CHILD. `lib/landing/config.js#loadTargetLandingConfig` is SYNCHRONOUS: it shells out to `git`
// (`lib/landing/git.js#runGitRaw` → `spawnSync`) up to four times, and it reads the committed
// `.ctm.json` with `git show`. That is fine inside the `land` CLI's own short-lived process (the
// runner and the submit child) but it is a main-thread stall inside CTM's server process — and it is
// exactly the read `lib/api/fleet.js`'s five-minute unaccounted/stranded alarm needs to know whether a
// queued job is publication-held. So every CTM-side caller goes through HERE: the synchronous reads
// happen in the child, and this process only awaits its stdout.
//
// LIFTED. This module is the server guard's own `readTargetPublishPolicy`, moved
// out of `lib/program/landing-publication-guard.js` verbatim so the landing side can share it without
// the program layer, and so `lib/landing/unaccounted-alarm.js` (CTM server) can reach it without
// pulling `loadTargetLandingConfig` into its own module closure. The guard re-exports it, so its
// callers and tests are unchanged.
//
// SHAPE. `{ok, target, publish}` on success, `{ok:false, code, message}` when the policy could not be
// read — a caller that must fail closed reads `ok !== true` as "cannot verify", never as "no policy".

const util = require('node:util');
const { execFile } = require('../process-launch');

// tools/git-test-env.js GIT_CONTEXT_ENV_KEYS: the child must not inherit an ambient GIT_DIR/GIT_WORK_TREE
// that points its `git` somewhere other than the directory it was handed. COPIED (lib/ must not depend on
// bin/), exactly as lib/api/landing.js#cliEnv copies it.
const GIT_CONTEXT_ENV_KEYS = Object.freeze([
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
]);

const POLICY_TIMEOUT_MS = 20000;
const POLICY_MAX_BUFFER = 1024 * 1024;
// The TARGET landing policy, read in a child so `loadTargetLandingConfig`'s synchronous git children run
// in that child's thread. `cwd` is the child's, so the policy is the repository the caller runs in.
// Resolved by absolute path, so the child's own cwd never changes which `config.js` it loads.
const POLICY_MODULE = require.resolve('./config');
const POLICY_CHILD_SRC = `
'use strict';
const { loadTargetLandingConfig } = require(${JSON.stringify(POLICY_MODULE)});
let out;
try {
  const config = loadTargetLandingConfig(process.cwd());
  out = { ok: true, target: config.target, publish: config.publish === undefined ? null : config.publish };
} catch (error) {
  out = { ok: false, code: String((error && error.code) || 'policy_unreadable'), message: String((error && error.message) || error) };
}
process.stdout.write(JSON.stringify(out));
`;

/**
 * The TARGET's publish policy (`publish` non-null and `publish.auto === true`), read
 * through a child process — the async equivalent of `loadTargetLandingConfig(cwd).publish`, whose
 * API surface and validation are therefore EXACTLY the runner's own.
 *
 * @param {string} cwd the directory the caller runs in
 * @param {Function} [execFileAsync] promisified execFile — `(file, args, options) => Promise<{stdout}>`;
 *   defaults to the repo's brokered `lib/process-launch` seam
 * @returns {Promise<{ok:true, target:string, publish:object|null}|{ok:false, code:string, message:string}>}
 */
async function readTargetPublishPolicy(cwd, execFileAsync = util.promisify(execFile)) {
  const env = { ...process.env };
  for (const key of GIT_CONTEXT_ENV_KEYS) delete env[key];
  let stdout = null;
  try {
    const res = await execFileAsync(process.execPath, ['-e', POLICY_CHILD_SRC], {
      cwd, env, timeout: POLICY_TIMEOUT_MS, maxBuffer: POLICY_MAX_BUFFER, encoding: 'utf8',
    });
    stdout = res && res.stdout;
  } catch (error) {
    // HANDLE: the child died, timed out or wrote nothing. Reported by the caller as an unreadable
    // policy — never as "no publish policy".
    return { ok: false, code: String((error && error.code) || 'policy_unreadable'), message: String((error && error.message) || error) };
  }
  try {
    const parsed = JSON.parse(String(stdout || ''));
    if (!parsed || typeof parsed !== 'object') return { ok: false, code: 'policy_unreadable', message: 'empty policy child output' };
    return parsed;
  } catch (error) {
    /* expected: a policy child that printed nothing parseable is unreadable, and the caller refuses */
    return { ok: false, code: 'policy_unreadable', message: String((error && error.message) || error) };
  }
}

module.exports = {
  readTargetPublishPolicy,
  GIT_CONTEXT_ENV_KEYS,
  POLICY_TIMEOUT_MS,
  POLICY_MAX_BUFFER,
  POLICY_MODULE,
  POLICY_CHILD_SRC,
};
