'use strict';

// The async git
// runner the related-sites engine (`packages/shared/related-sites.js#computeRelatedSites`) drives, extracted into
// its own LEAF module so a terminal-path consumer can reuse the ONE runner WITHOUT importing
// `lib/api/lane-probe.js`.
//
// Why a leaf: `lib/api/lane-probe.js` pulls in `lib/lane-probe/door.js`, whose lazy `require`s of
// `tools/test-plan.js` … reach `tools/lib/lint-mask.js`; tools/test-impact-graph.js counts EVERY static
// `require()` call site (nested or not), so a second reacher of lane-probe.js (the completeness check in
// `lib/session-create/worker-completeness.js`) pushed `tools/lib/lint-mask.js` over the test-reach hub ceiling
// (`hubFilesOver25Pct`, the test-reach diagnosis). This module requires ONLY
// `node:util` and the brokered launcher `../process-launch`, so it adds no such edge — and production
// callers in `lib/api/lane-probe.js` import it right back, so there is still exactly ONE runner.
//
// Main-thread rule: the child is launched through lib/process-launch.js's broker-backed `execFile`,
// already promisified — never a sync child and never `node:child_process` here.
//
// Behaviour is byte-for-byte what `lib/api/lane-probe.js#relatedGitRunner` did before the extraction:
// `git -C <cwd> --no-optional-locks <args>`, a per-call timeout and a 1 MiB buffer. Only a GENUINE
// non-zero exit is a RESULT (`git grep` exits 1 for "no match" and the engine reads that code), so a
// number-coded, un-killed exit resolves as `{code, stdout}`. Everything else REJECTS with a named Error,
// because the engine reads an unresolved code as "no match" and would silently drop sites:
//   - a TIMEOUT kill (`error.killed === true` and/or `error.signal` set, `code` not a number), and
//   - a spawn error with no numeric `code` (e.g. a missing `git`, `code === 'ENOENT'`).
//
// One more NON-FATAL shape. When a
// single child prints more than `maxBuffer`, `execFile` rejects with the STRING code
// `ERR_CHILD_PROCESS_STDIO_MAXBUFFER` (`error.code` is not a number, so it is neither a genuine exit
// nor a kill). The output is incomplete, so it cannot be read as a result — but it is not a failure
// of git either. For a per-token / per-symbol `git grep` it means "far too many matches to be a
// candidate" and must be a skip, not fatal (a >1 MiB match set is orders of magnitude past the
// engine's RARE_DF_MAX/CALLER_REFS_MAX bounds, so it can never contribute a site). The runner
// therefore resolves it as `{code: null, stdout: '', overflow: true}`; the engine skips a search call
// and fails a call whose full output it needs. A TIMEOUT kill is still fatal even if it reports the
// same code, and any other non-numeric code remains fatal as before.

const { promisify } = require('node:util');
const { execFile } = require('../process-launch');

const execFileAsync = promisify(execFile);

// The same 1 MiB per-call cap worker-progress.js#runGit uses; the engine clamps to MAX_STDOUT.
const RELATED_GIT_MAX_BUFFER_BYTES = 1024 * 1024;

// The string `code` `execFile` rejects with when a child prints more than `maxBuffer` bytes.
const OUTPUT_OVERFLOW_CODE = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';

/**
 * The async git runner `computeRelatedSites` drives (the worker-progress.js#runGit pattern).
 *
 * @param {string} cwd the repository to run git in (`-C`)
 * @param {{execFileAsync?: (file: string, args: string[], opts: object) => Promise<{stdout: string, stderr: string}>}} [seams]
 *        an optional PROMISE-shaped execFile override, exactly like the default: `lib/api/lane-probe.js`
 *        passes its `configure({execFileAsync})` test seam here, so a stubbed child error can drive the
 *        classification below. Omitted (or not a function) ⇒ the brokered promisified `execFile`.
 * @returns {(args: string[], opts?: {timeoutMs?: number}) => Promise<{code: number|null, stdout: string, overflow?: true}>}
 */
function relatedGitRunner(cwd, { execFileAsync: execFileAsyncSeam } = {}) {
  const run = typeof execFileAsyncSeam === 'function' ? execFileAsyncSeam : execFileAsync;
  return async function runner(args, { timeoutMs } = {}) {
    const argv = Array.isArray(args) ? args : [];
    let stdout;
    try {
      ({ stdout } = await run('git', ['-C', cwd, '--no-optional-locks', ...argv], {
        timeout: Number.isFinite(timeoutMs) ? timeoutMs : 5000,
        maxBuffer: RELATED_GIT_MAX_BUFFER_BYTES,
        encoding: 'utf8',
        windowsHide: true,
      }));
    } catch (error) {
      const killed = !!(error && (error.killed === true || error.signal));
      if (error && typeof error.code === 'number' && !killed) {
        return { code: error.code, stdout: typeof error.stdout === 'string' ? error.stdout : '' };
      }
      // Output overflow: non-fatal, incomplete output (see the header). A timeout kill wins: it is
      // still fatal even if the child also reports the overflow code.
      if (error && error.code === OUTPUT_OVERFLOW_CODE && !killed) {
        return { code: null, stdout: '', overflow: true };
      }
      const cause = (error && error.message) || String(error);
      const codeNote = error && error.code !== undefined && error.code !== null ? ` (code ${error.code})` : '';
      const sigNote = killed ? ` (signal ${(error && error.signal) || 'SIGTERM'})` : '';
      throw new Error(`git ${argv.join(' ') || '<no args>'} did not exit normally: ${cause}${codeNote}${sigNote}`);
    }
    return { code: 0, stdout: typeof stdout === 'string' ? stdout : String(stdout || '') };
  };
}

module.exports = { relatedGitRunner, RELATED_GIT_MAX_BUFFER_BYTES, OUTPUT_OVERFLOW_CODE };
