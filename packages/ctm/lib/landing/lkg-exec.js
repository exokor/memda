'use strict';
// the RE-EXEC shim for the recovery verbs.
//
// A change to main's landing code can make every `land` start throw, including the
// owner-directed merge of its own revert (`lib/api/landing.js#landMergeWithCli` runs MAIN's
// land.js). `land requeue` and `land merge --receipt` are the two verbs that must keep working when
// main's landing code is broken — they are how a bad landing change is undone — so they are the two
// this shim hands to the last-known-good checkout lib/landing/lkg.js recorded.
//
// NODE BUILTINS ONLY (fs, path, child_process), by construction: this file must load and run when
// every other landing module is broken. It requires nothing from the landing library — not the git
// wrapper, not the state writers, not `lib/env-flags` — so a syntax error, a throwing require or a
// missing dependency anywhere else in `lib/landing/` cannot stop the recovery path. That is also why
// it re-implements the flag's truthiness inline instead of reading `LAND_LKG` through lib/env-flags.
//
// The contract, in full:
//   * It applies to the recovery verbs ONLY: `requeue`, and `merge` with `--receipt`. Every other
//     invocation returns immediately and runs the CLI it was started with.
//   * `LAND_LKG=0` disables the hop entirely (the same switch lib/landing/lkg.js reads).
//   * `LAND_LKG_EXEC=1` means "this process IS the re-executed one": it never hops again, so a
//     recorded checkout can never ping-pong.
//   * The record is read from `<git-common-dir>/landing/lkg/current.json`; the checkout it names is
//     `<git-common-dir>/landing/lkg/<commit>/<cli>`, and the hop happens only when that file exists
//     and is not the file this process is running.
//   * ANY failure to resolve — no git, no record, bad JSON, a missing checkout, a path that is not
//     the recorded one — falls through to the normal CLI. This shim never blocks a verb: the worst
//     case is exactly today's behaviour.
//
// One line in `bin/land.js` (right after `'use strict';`) calls
// `require('../lib/landing/lkg-exec').maybeReexec(process.argv, __filename)`.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const LANDING_DIRNAME = 'landing';
const LKG_DIRNAME = 'lkg';
const CURRENT_FILENAME = 'current.json';
const EXEC_FLAG = 'LAND_LKG_EXEC';
const OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const FALSY_TOKENS = new Set(['0', 'false', 'no', 'off']);

// `LAND_LKG` default ON, and the same tokens lib/env-flags' boolFlag calls false — spelled inline
// because this file may not require that module (builtins only).
function lkgEnabled(env) {
  const raw = env ? env.LAND_LKG : undefined;
  if (raw === undefined || raw === null || String(raw).trim() === '') return true;
  return !FALSY_TOKENS.has(String(raw).trim().toLowerCase());
}

// The two recovery verbs, and nothing else. `merge` counts only with `--receipt` (the
// receipt-bound owner-directed merge); the agent-facing `merge --owner-directed` front door is not
// touched.
function isRecoveryVerb(argv) {
  const verb = Array.isArray(argv) ? argv[2] : null;
  if (verb === 'requeue') return true;
  if (verb !== 'merge') return false;
  return argv.slice(3).some((arg) => arg === '--receipt' || (typeof arg === 'string' && arg.startsWith('--receipt=')));
}

// The landing root inside the common dir: `<git-common-dir>/landing` — the same root
// lib/landing/state.js#landingDir answers, spelled here so this file needs no landing module.
function lkgRootOf(common) {
  return path.join(common, LANDING_DIRNAME, LKG_DIRNAME);
}

// `<git-common-dir>` as git itself absolutizes it, or null when git cannot be asked.
function gitCommonDir(cwd, options) {
  const spawn = options.spawnSync || spawnSync;
  let res;
  try {
    res = spawn('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd, encoding: 'utf8' });
  } catch (error) {
    /* expected: no git on PATH — the caller runs the CLI it was started with */
    return null;
  }
  if (!res || res.status !== 0) return null;
  const dir = String(res.stdout || '').trim();
  return dir || null;
}

// The checkout path a PARSED record names inside `common`, or null when the record cannot locate
// one. Pure — no filesystem, no spawn — so the server-thread reader in lib/api/landing.js can reuse
// exactly this validation with its own ASYNC reads (it must never take a synchronous call).
function lkgCliForRecord(common, record) {
  if (typeof common !== 'string' || !common) return null;
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  const commit = record.commit;
  const cli = record.cli;
  if (typeof commit !== 'string' || !OID_RE.test(commit)) return null;
  // Only a relative, POSIX-spelled path inside the checkout is honoured — never an absolute path
  // and never a traversal out of `<landing>/lkg/<commit>`.
  if (typeof cli !== 'string' || !cli || cli.startsWith('/') || path.isAbsolute(cli)) return null;
  const segments = cli.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..' || segment.includes('\\'))) return null;
  return path.join(lkgRootOf(common), commit, ...segments);
}

// The last-known-good CLI the record names, or null when there is nothing honest to run.
function lkgCliPath(common, options = {}) {
  const fsImpl = options.fs || fs;
  let raw;
  try {
    raw = fsImpl.readFileSync(path.join(lkgRootOf(common), CURRENT_FILENAME), 'utf8');
  } catch (error) {
    /* expected: no record (ENOENT) — nothing was ever recorded, or LAND_LKG was off */
    return null;
  }
  let record;
  try {
    record = JSON.parse(raw);
  } catch (error) {
    /* expected: a torn or garbled record is not a record — the CLI runs itself */
    return null;
  }
  return lkgCliForRecord(common, record);
}

function realpathOrNull(target, options) {
  const fsImpl = options.fs || fs;
  try {
    return fsImpl.realpathSync(target);
  } catch (error) {
    /* expected: the recorded checkout is gone (or was never materialized) — fall through */
    return null;
  }
}

/**
 * Re-execute a recovery verb from the recorded last-known-good checkout, when there is one.
 *
 * @param {string[]} argv process.argv of the CLI that is starting
 * @param {string} selfFile __filename of that CLI
 * @param {{cwd?:string, env?:object, spawnSync?:Function, fs?:object, exit?:Function}} [options]
 * @returns {number|null} null when the caller must keep running (always, for a non-recovery verb or
 *   any failure to resolve); otherwise the process has exited with the child's status.
 */
function maybeReexec(argv, selfFile, options = {}) {
  const env = options.env || process.env;
  const exit = options.exit || process.exit;
  try {
    if (!isRecoveryVerb(argv)) return null;
    if (!lkgEnabled(env)) return null;
    if (String(env[EXEC_FLAG] || '').trim() === '1') return null;
    if (typeof selfFile !== 'string' || !selfFile) return null;
    const cwd = options.cwd || process.cwd();
    const common = gitCommonDir(cwd, options);
    if (!common) return null;
    const cli = lkgCliPath(common, options);
    if (!cli) return null;
    const self = realpathOrNull(selfFile, options);
    const target = realpathOrNull(cli, options);
    // Same file: this process already IS the last-known-good CLI — there is nothing to hop to.
    if (!self || !target || self === target) return null;
    const spawn = options.spawnSync || spawnSync;
    const result = spawn(process.execPath, [cli, ...argv.slice(2)], {
      stdio: 'inherit',
      env: { ...env, [EXEC_FLAG]: '1' },
    });
    const status = result && typeof result.status === 'number' ? result.status : 1;
    exit(status);
    return status;
  } catch (error) {
    /* expected: RECOVERY PATHS MUST NEVER BLOCK A VERB. Anything unexpected here — an unreadable
       record, a spawn failure, a filesystem that cannot be resolved — leaves the caller running the
       CLI it was started with, which is exactly the behaviour. */
    return null;
  }
}

module.exports = {
  maybeReexec,
  isRecoveryVerb,
  lkgEnabled,
  lkgCliForRecord,
  lkgCliPath,
  gitCommonDir,
  lkgRootOf,
  LANDING_DIRNAME,
  LKG_DIRNAME,
  CURRENT_FILENAME,
  EXEC_FLAG,
};
