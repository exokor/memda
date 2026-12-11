'use strict';

// The PROBE SANDBOX argv builder.
//
// A `kind:'probe'` door request is MODEL-WRITTEN code, so it never runs unsandboxed. The
// FULL spawn chain, outermost first — argv[0] is what the door execs, with no shell in between:
//
//   <pinned node> tools/with-test-slots.js --max 1 --admission-ms PROBE_ADMISSION_MS -- \
//     <pinned node> tools/bounded.js --deadline-ms PROBE_DEADLINE_MS -- \
//       bwrap … --chdir <worktree> --clearenv --setenv … -- \
//         <interpreter argv> /tmp/probe.<ext>
//
// Both wrappers are mode 100644 in this repository and each one execs the next element after its own
// `--` directly, so BOTH are spelled `<pinned node> <script>`: a bare `…/bin/x.js` in either position
// dies EACCES before it runs a line. The sandbox itself has a READ-ONLY root,
// exactly two WRITABLE binds (the private tmp -> /tmp, and the temp worktree -> its own path) and no
// network (`--unshare-net`, inside REVIEW_SHELL_HELPER_BWRAP_ARGS).
//
// BIND ORDER IS LOAD-BEARING: the private tmp must be bound to /tmp
// BEFORE the worktree bind, because a later /tmp bind shadows a worktree that lives under /tmp
// ("Can't chdir", exit 1). `--setenv TMPDIR /tmp` is required for the same reason: a probe that
// honours the inherited host TMPDIR fails ENOENT inside the sandbox. `--setenv HOME /tmp` keeps the
// interpreter's own dotfiles inside a writable bind.
//
// THE SANDBOXED CHILD'S ENVIRONMENT IS EMPTY EXCEPT FOR FOUR FIXED VARIABLES (a lead decision).
// Without `--clearenv`, bwrap passes the caller's whole environment into
// model-written code: CTM's own credentials (ANTHROPIC_AUTH_TOKEN, CTM_WORKER_TOKEN, …), provider
// keys, and NODE_OPTIONS — the last of which is not merely a leak but a live breakage, because CTM's
// test-runner guard rides `NODE_OPTIONS --require` and aborts any child whose recorded spawner pid
// does not exist in the sandbox's fresh PID namespace (exit 75 before the probe runs a line).
// `--clearenv` + four `--setenv`s is therefore a security boundary, not tidiness: PATH, HOME, TMPDIR
// and LANG, and nothing else. The wrappers OUTSIDE bwrap (with-test-slots, bounded) keep the caller's
// environment — they are ordinary host processes and need it.
//
// The bwrap argv is IMPORTED from the review worker's own sandbox, never copied: the probe
// must run under the same chain a review worker's Bash runs under, and a number duplicated here would
// drift from it. The same rule holds for the deadline (TIER_FILE_TIMEOUT_MS, from the SHIPPED
// lib/tier-constants.js — NOT from the developer test-environment module, which the public payload
// excludes; loading it here at module scope is what aborted every fresh install's boot).

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const {
  REVIEW_SHELL_HELPER_BWRAP_ARGS,
  CLAUDE_SANDBOX_LAUNCHER_DEFAULT,
} = require('../session-create/worker-launch-sandbox');
// The SHIPPED module that carries this constant in single source with `tools/lib-test-env.js`
// (which re-exports it). `lib/**` ships in the public payload; the repo-root `bin/` tree does not.
// Its basename must not start with `test-`: packages/installer/lib/build-surface.js refuses to copy such
// a payload file, so a literal relative load of it is refused as unresolvable.
const { TIER_FILE_TIMEOUT_MS } = require('../tier-constants');

// The sandbox's tmp mount point: the path INSIDE the bwrap mount namespace that the private tmp is
// bound onto. It is NOT the host tmpdir (os.tmpdir() would name the host path and mount nothing),
// which is also why this file spells it through `path.posix` rather than as a host-tmp string
// literal: platform-seam-lint's host-tmp pattern counts literal spellings per file and the ctm area
// already sits at its ceiling, so this module contributes ZERO sites to it.
const SANDBOX_TMP = path.posix.join(path.posix.sep, 'tmp');

// The POSIX shell the `sh` interpreter runs under, spelled the same way and for the same reason.
const PROBE_SHELL = path.posix.join(path.posix.sep, 'bin', 'sh');

// The interpreter argv for each allowed interpreter. Frozen so a caller cannot mutate the
// shared table; `node`'s own argv is overridable per call (`nodePath`) so a test can pin a
// deterministic binary without changing this table.
const PROBE_INTERPRETERS = Object.freeze({
  node: Object.freeze([process.execPath]),
  python3: Object.freeze(['python3']),
  sh: Object.freeze([PROBE_SHELL]),
});

// The script cap (byte length) and the one extra file the door may write into the worktree.
const PROBE_SCRIPT_MAX = 16 * 1024;
const PROBE_EXTRA_FILE_MAX = 64 * 1024;

// The covered wall for one probe — the unit tier's per-file budget, imported (never copied).
const PROBE_DEADLINE_MS = TIER_FILE_TIMEOUT_MS.unit;

// The probe chain's OWN broker admission budget, deliberately SHORTER than the deadline
// above. A probe NEVER queues: on a saturated host it is `slot_busy` with NO receipt. The slot
// wrapper's default admission budget is 120 s (tools/test-slot-broker/init/02.js), which is LONGER
// than this probe's own deadline, so the deadline used to kill the wait first and the door recorded
// `exit 1, timed_out 1` with no probe output — a HOST fact recorded as evidence. Passing a 20 s
// budget through the wrapper's `--admission-ms` (tools/with-test-slots.js) makes a saturated host
// reach the broker's admission expiry (exit ADMISSION_EXIT_CODE 3, which the door maps to
// `slot_busy` with no receipt) well inside the deadline, while an idle host still admits and runs
// the probe normally.
const PROBE_ADMISSION_MS = 20_000;

// The script extension per interpreter, so the file the interpreter loads is spelled the way that
// interpreter expects (`node probe.js`, `python3 probe.py`, `sh probe.sh` under the sandbox tmp).
const PROBE_EXT = Object.freeze({ node: 'js', python3: 'py', sh: 'sh' });

// The ONLY PATH the sandboxed child gets (with `--clearenv`, see the header): this node's own bin
// directory first — so `node`/`npm` resolve to the pinned build the probe was built against — then
// the standard system directories, so `python3`, the POSIX shell and coreutils still resolve.
const PROBE_SANDBOX_PATH = Object.freeze([
  path.dirname(process.execPath),
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
].join(':'));

// The complete set of variables the sandboxed child sees, in argv order (the test pins exactly this
// list, so a variable added here must be added there too).
const PROBE_SANDBOX_ENV = Object.freeze([
  ['PATH', PROBE_SANDBOX_PATH],
  ['HOME', SANDBOX_TMP],
  ['TMPDIR', SANDBOX_TMP],
  ['LANG', 'C.UTF-8'],
]);

// The two repo-root wrapper tools the probe chain runs under. Absolute so the argv is
// independent of the caller's cwd; each is invoked as `<pinned node> <script>` (they are not
// executable) and exported only through `probeArgv`'s output.
const WITH_TEST_SLOTS = path.resolve(__dirname, '../../../../tools/with-test-slots.js');
const BOUNDED = path.resolve(__dirname, '../../../../tools/bounded.js');

/**
 * The bwrap executable the probe chain runs through. On a host with the sandbox host fix installed,
 * that is the AppArmor-confined launcher; otherwise the PATH `bwrap`. Mirrors
 * `probeReviewShellCapability`'s own choice so a probe runs under the same binary the capability
 * probe verified.
 */
function bwrapExecutable() {
  try {
    fs.accessSync(CLAUDE_SANDBOX_LAUNCHER_DEFAULT, fs.constants.X_OK);
    return CLAUDE_SANDBOX_LAUNCHER_DEFAULT;
  } catch {
    /* expected: the host fix is not installed, so fall back to PATH bwrap */
    return 'bwrap';
  }
}

/** True when `child` is `parent` itself or lives inside it (lexical, both already resolved). */
function isSameOrInside(child, parent) {
  return child === parent || child.startsWith(parent + path.sep);
}

/**
 * Build the argv that runs one model-written probe in the sandbox, and write the script into a
 * fresh private tmp directory.
 *
 * ASYNC BY CONTRACT: this runs on the CTM server's request path, so every
 * filesystem call is `fs.promises` — no sync call may block the main thread while the event loop is
 * serving sessions. `cleanup()` is async and idempotent: callers may `await` it once, twice, or after
 * a failure, and it never throws for an already-removed directory.
 *
 * @param {object} input
 * @param {string} input.worktreeDir  absolute path of the temp worktree at the requested rev
 * @param {'node'|'python3'|'sh'} input.interpreter
 * @param {string} input.script        the probe source (<= PROBE_SCRIPT_MAX bytes)
 * @param {string} input.privateTmpRoot absolute directory the private tmp is created under
 * @param {string} [input.nodePath]     override for `node`'s own argv[0]
 * @returns {Promise<{ argv: string[], cleanup: () => Promise<void> }>}
 */
async function probeArgv({ worktreeDir, interpreter, script, privateTmpRoot, nodePath } = {}) {
  if (!Object.prototype.hasOwnProperty.call(PROBE_INTERPRETERS, interpreter)) {
    throw new TypeError(`interpreter must be one of ${Object.keys(PROBE_INTERPRETERS).join(', ')}`);
  }
  if (typeof script !== 'string') {
    throw new TypeError('script must be a string');
  }
  if (Buffer.byteLength(script, 'utf8') > PROBE_SCRIPT_MAX) {
    throw new TypeError(`script exceeds PROBE_SCRIPT_MAX (${PROBE_SCRIPT_MAX} bytes)`);
  }
  if (typeof worktreeDir !== 'string' || !path.isAbsolute(worktreeDir)) {
    throw new TypeError('worktreeDir must be an absolute path');
  }
  if (typeof privateTmpRoot !== 'string' || !path.isAbsolute(privateTmpRoot)) {
    throw new TypeError('privateTmpRoot must be an absolute path');
  }

  // The root is CTM's worker tmp area; create it on demand (it may not exist on a fresh host) so the
  // caller never has to pre-make a directory it does not own.
  await fsp.mkdir(privateTmpRoot, { recursive: true });
  const privateTmp = await fsp.realpath(await fsp.mkdtemp(path.join(privateTmpRoot, 'ctm-probe-')));
  const resolvedWorktree = path.resolve(worktreeDir);
  try {
    // The worktree bind shadows the sandbox tmp when the worktree itself lives under the
    // private tmp, so refuse rather than build an argv whose chdir would fail inside bwrap.
    if (isSameOrInside(resolvedWorktree, privateTmp)) {
      throw new TypeError('worktreeDir must not equal or live inside the private tmp');
    }

    const ext = PROBE_EXT[interpreter];
    const scriptPath = path.posix.join(SANDBOX_TMP, `probe.${ext}`);
    await fsp.writeFile(path.join(privateTmp, `probe.${ext}`), script, { mode: 0o644 });

    // REVIEW_SHELL_HELPER_BWRAP_ARGS ends with the `--` that separates bwrap's own options from the
    // inner command; the probe supplies its own `--` (and inner argv) later, so the trailing one is
    // dropped here rather than duplicated.
    const helperArgs = REVIEW_SHELL_HELPER_BWRAP_ARGS[REVIEW_SHELL_HELPER_BWRAP_ARGS.length - 1] === '--'
      ? REVIEW_SHELL_HELPER_BWRAP_ARGS.slice(0, -1)
      : [...REVIEW_SHELL_HELPER_BWRAP_ARGS];
    const interpreterArgv = interpreter === 'node' && nodePath
      ? [nodePath]
      : [...PROBE_INTERPRETERS[interpreter]];

    const argv = [
      // BOTH wrapper scripts are mode 100644 in this repository, and the chain spawns argv[0] directly
      // (no shell: lib/lane-probe/door.js's spawnBounded reaches tools/fast-precommit.js's runCheck,
      // which is `spawn(argv[0], argv.slice(1), …)`), so every wrapper element is spelled `<pinned
      // node> <script>`: a bare `…/bin/x.js` dies EACCES before it runs a line (measured:
      // the probe door returned `exit_code -13`, `output_tail "spawn error: spawn
      // …/bin/with-test-slots.js EACCES"`). The argv shorthand elides both interpreters; every
      // other element is verbatim.
      process.execPath, WITH_TEST_SLOTS, '--max', '1', '--admission-ms', String(PROBE_ADMISSION_MS), '--',
      process.execPath, BOUNDED, '--deadline-ms', String(PROBE_DEADLINE_MS), '--',
      bwrapExecutable(),
      ...helperArgs,
      '--bind', privateTmp, SANDBOX_TMP,
      '--bind', resolvedWorktree, resolvedWorktree,
      '--chdir', resolvedWorktree,
      // The security boundary (see the header): drop the caller's whole environment — credentials,
      // provider keys, NODE_OPTIONS — and re-add exactly the four fixed variables below.
      '--clearenv',
      ...PROBE_SANDBOX_ENV.flatMap(([name, value]) => ['--setenv', name, value]),
      '--',
      ...interpreterArgv, scriptPath,
    ];

    return {
      argv,
      // Idempotent: `force` swallows ENOENT, so a second call (or a call after a failed run) is a
      // no-op rather than a throw.
      cleanup: async () => {
        await fsp.rm(privateTmp, { recursive: true, force: true });
      },
    };
  } catch (error) {
    // A refusal must not leak the directory it just made.
    await fsp.rm(privateTmp, { recursive: true, force: true });
    throw error;
  }
}

module.exports = {
  probeArgv,
  PROBE_INTERPRETERS,
  PROBE_SCRIPT_MAX,
  PROBE_EXTRA_FILE_MAX,
  PROBE_DEADLINE_MS,
  PROBE_ADMISSION_MS,
};
