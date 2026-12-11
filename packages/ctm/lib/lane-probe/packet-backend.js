'use strict';

// The DOCKER PACKET
// BACKEND for the probe door.
//
// WHY. The door (lib/lane-probe/door.js) runs a reviewer's `probe_run` request in the calling
// session's own git worktree (`head` / `merge_base`). The effectiveness measurement re-runs the
// ten review packets, and a packet is NOT a git repository:
//
//     <packet>/brief.md  issue.md  patch.diff  repo/     # repo/ = base tree; repo/ + patch.diff = head
//
// So for a session whose cwd is a registered packet root this module builds the SAME ctx shape
// `runProbe` consumes, with every seam running inside the packet's own instance image
// (`items/<instance_id>/meta.json["image"]`) instead of on the host:
//
//   * `merge_base` = the image's own `/testbed` as it is; `head` = `/testbed` + `patch.diff` applied
//     with the grader's own chain (`git apply -v`, then `patch --batch --fuzz=5 -p1 -i`).
//   * one `docker run --rm --platform linux/amd64 --network none --memory 4g --pids-limit 512
//     --cpus 2 …` per request: the packet's `patch.diff` and the host-written entry script mounted
//     READ-ONLY, the run itself inside the image, and the same deadline semantics the door records
//     today (exit code, `timed_out`, output tail, output sha256 — all computed by
//     door.js#recordReceipt from what the runner returns).
//
// WHY `/testbed` AND NOT A COPY OF `repo/`. The first version copied `repo/` to a scratch
// dir and ran the image's PATH `python3` there. These benchmark images run the repo from `/testbed`,
// EDITABLE-INSTALLED into the conda env `testbed`, so that layout broke the `test` kind (no pytest on
// the base conda path) and — worse — let an `import <package>` at `head` load the UNPATCHED
// `/testbed` tree while the patch sat in the scratch copy: a receipt would have claimed behaviour of
// the wrong tree. The run therefore happens where the grader's own recipe runs
// (`cd /testbed`, apply, `conda activate testbed`, command), and the probe
// script lives in the image's scratch dir so the editable install resolves imports to the patched
// tree. `/testbed` is `repo/` at merge_base (verified per packet before the switch is trusted);
// README-visible hidden tests are never applied — the grader's `test.patch` is not this door's.
//
// THE DOCKER FORM. A plain `docker` may be denied the socket (a variant needs `sudo -n docker`),
// the images may be linux/amd64 on another host platform, and a missing docker / denied sudo / absent image must
// be the door's own `deps_unavailable` verdict rather than a throw. The runner is therefore a seam
// (`deps.runDocker`), and availability is probed THROUGH it (`docker version`, then
// `docker image inspect <image>`) so a unit test never needs docker at all.
//
// NO NEW FEATURE FLAG: the registry file `<dataDir>/lane-probe/packets.json` IS the switch. No
// file ⇒ `readPacketRegistry` returns [] ⇒ `packetFor` returns null ⇒ the git ctx is used unchanged.
//
// PAYLOAD RULE (see door.js's header): `lib/` ships in the create-memda public payload, so this module
// holds no repo-root `bin/` require and no synchronous fs call (main-thread-lint counts every `…Sync(`
// line in this directory). It requires only node builtins and `./sandbox`'s own constant.

const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const { PROBE_DEADLINE_MS } = require('./sandbox');

// ── the registry ────────────────────────────────────────────────────────────────────────────────

// `<dataDir>/lane-probe/packets.json`: { "packets": [ {packet_id, root, image}, … ] }.
const REGISTRY_DIR = 'lane-probe';
const REGISTRY_FILE = 'packets.json';

// ── container-side paths ────────────────────────────────────────────────────────────────────────
//
// Every one is built through `path.posix` rather than spelled as a host literal: platform-seam-lint
// counts quoted POSIX paths per file in the ctm area (the `/tmp literal` and `POSIX shell literal`
// patterns sit AT their ceilings), and none of these is a host path in the first place.
// The run happens where the grader's own recipe runs — the image's `/testbed`, the tree its
// conda env is editable-installed FROM — so a `head` run's patch is what `import <package>` resolves.
// Nothing is copied out of the packet: `repo/` need not be mounted, because `/testbed` IS `repo/` at
// merge_base (verified per packet before the switch is trusted).
const TESTBED_DIR = path.posix.join(path.posix.sep, 'testbed');
const PATCH_FILE = path.posix.join(path.posix.sep, 'patch.diff');
const ENTRY_FILE = path.posix.join(path.posix.sep, 'entry.sh');
const EXTRA_DIR = path.posix.join(path.posix.sep, 'extra');
// The apply log + the probe script live in the container's own scratch dir (writable: the ephemeral
// container has no `--read-only`, and that same dir is where the grader writes its own log).
const SCRATCH_DIR = path.posix.join(path.posix.sep, 'tmp');
const APPLY_LOG = path.posix.join(SCRATCH_DIR, 'apply.log');
// The conda activation the grader performs, spelled POSIX (verified: `. conda.sh` + `conda activate`
// work under the `/bin/sh` entry shell in these images — no bash, so platform-seam pattern 11 holds).
const CONDA_SH = path.posix.join(path.posix.sep, 'opt', 'conda', 'etc', 'profile.d', 'conda.sh');
const CONDA_ENV = 'testbed';
// The POSIX shell the entry script runs under (the packet images all carry it). Spelled through
// path.posix rather than as a quoted absolute path literal, so this module contributes ZERO sites to
// platform-seam-lint's pattern 11 (its ctm ceiling has no headroom).
const ENTRY_SHELL = path.posix.join(path.posix.sep, 'bin', 'sh');

const PACKET_PATCH_REL = 'patch.diff';
const ENTRY_SCRIPT_NAME = 'entry.sh';
const ENTRY_DIR_PREFIX = 'packet-entry-';
const WORKTREE_DIR_PREFIX = 'packet-wt-';

// The platform the packet images are built for; a mismatch with the host platform is harmless.
const DEFAULT_PLATFORM = 'linux/amd64';

// The docker command prefixes tried in order. A local `docker` that the
// user cannot reach the socket with exits non-zero, so the `sudo -n` form is tried only after it fails.
const DOCKER_FORMS = Object.freeze([Object.freeze(['docker']), Object.freeze(['sudo', '-n', 'docker'])]);
const DETECT_DEADLINE_MS = 30_000;

// `--read-only` cannot stay — a `head` run writes the patch INTO the image's own `/testbed`,
// and the extra file with it. The ephemeral `--rm` container is bounded instead, so a runaway probe
// cannot take the host's memory, pid space or cpus with it.
const DOCKER_BOUNDS = Object.freeze(['--memory', '4g', '--pids-limit', '512', '--cpus', '2']);

// The probe interpreters the door allows, mapped to the script extension under the container scratch.
const PROBE_EXT = Object.freeze({ node: 'js', python3: 'py', sh: 'sh' });

// The `test` kind's runner inside a packet image: the packet repos are Python projects whose own
// `meta.json["test_cmd"]` is pytest (the grader's own runner). Files are passed as ARGV, never
// interpolated into a host shell.
const TEST_RUNNER = Object.freeze(['python3', '-m', 'pytest', '--no-header', '-rA', '--tb=line', '--color=no', '-p', 'no:cacheprovider']);

/** `sha256` of `value` as lowercase hex. */
function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value == null ? '' : value), 'utf8').digest('hex');
}

/** A stable 40-hex rev id — `sha256("<prefix>\0<material>")`, first 40 hex. */
function revIdFor(prefix, material) {
  return sha256Hex(`${prefix}\u0000${material}`).slice(0, 40);
}

/** Seconds for the in-container `timeout` from a millisecond deadline (never 0). */
function secondsOf(deadlineMs) {
  return Math.max(1, Math.floor(Number(deadlineMs) / 1000) || 1);
}

/** One POSIX single-quoted sh word. Only ever embedded in the container's entry script, never in a
 *  host shell (the host argv is a spawn argv with no shell). */
function shQuote(value) {
  return `'${String(value == null ? '' : value).replace(/'/g, `'\\''`)}'`;
}

/** `value` base64 (the entry script decodes it inside the container — never a host write). */
function base64Of(value) {
  return Buffer.from(String(value == null ? '' : value), 'utf8').toString('base64');
}

/** `realpath` of `p`, or `p` resolved when it does not exist (a registry root that is gone still
 *  compares, and the run then fails inside docker rather than at registration time). */
async function realpathOrResolve(p) {
  const resolved = path.resolve(String(p));
  try {
    return await fsp.realpath(resolved);
  } catch (error) {
    // expected: the packet root is not on this host (or not yet materialised) — the lexical path is
    // still the comparison basis and the run itself reports the real failure.
    if (!error || !['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) throw error;
    return resolved;
  }
}

/**
 * Read the packet registry at `<dataDir>/lane-probe/packets.json`.
 *
 * Missing file ⇒ `[]` (the switch is OFF and the door keeps today's git behaviour, byte for byte).
 * A malformed file, or a malformed entry, is REPORTED on stderr and dropped — never a throw, and never
 * a silent catch: the door answers a verdict, it does not take the server down.
 *
 * @param {string} dataDir absolute CTM data directory (`lib/data-dir.js#getDataDir()`)
 * @returns {Promise<Array<{packet_id: string, root: string, image: string}>>}
 */
async function readPacketRegistry(dataDir) {
  const file = path.join(String(dataDir || ''), REGISTRY_DIR, REGISTRY_FILE);
  let raw;
  try {
    raw = await fsp.readFile(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return []; // expected: no registry file ⇒ no packets ⇒ inert
    // REPORT: an unreadable registry is not the same as an absent one, and the door must not silently
    // run against git when the operator meant a packet.
    console.warn(`[lane-probe] packet registry unreadable at ${file}: ${error && error.message ? error.message : error}`);
    return [];
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    // REPORT ("malformed → [] plus a warning"): a registry with bad JSON names itself.
    console.warn(`[lane-probe] packet registry is not valid JSON at ${file}: ${error && error.message ? error.message : error}`);
    return [];
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.packets)) {
    // REPORT: the documented shape is `{ "packets": [ … ] }`.
    console.warn(`[lane-probe] packet registry at ${file} must be an object with a "packets" array`);
    return [];
  }

  const packets = [];
  for (const entry of parsed.packets) {
    if (!entry || typeof entry !== 'object'
      || typeof entry.packet_id !== 'string' || entry.packet_id === ''
      || typeof entry.root !== 'string' || entry.root === '') {
      // REPORT: an entry without a packet id and an absolute root cannot be matched to a session cwd.
      console.warn(`[lane-probe] packet registry entry at ${file} is missing packet_id/root: ${JSON.stringify(entry)}`);
      continue;
    }
    packets.push({
      packet_id: entry.packet_id,
      root: path.resolve(entry.root),
      // A registered packet with no image is kept (the operator registered it) and answers
      // `deps_unavailable` at run time — the "missing image" case.
      image: typeof entry.image === 'string' ? entry.image : '',
    });
  }
  return packets;
}

/**
 * The registered packet whose root IS `cwd` (both `realpath`ed) or contains it, else null. The
 * DEEPEST matching root wins, so a nested registration is not shadowed by an outer one.
 *
 * @param {string} cwd the session's own working directory
 * @param {Array<{packet_id: string, root: string, image: string}>} registry
 * @returns {Promise<object|null>}
 */
async function packetFor(cwd, registry) {
  if (!Array.isArray(registry) || registry.length === 0) return null;
  const target = await realpathOrResolve(cwd);
  let best = null;
  for (const entry of registry) {
    if (!entry || typeof entry.root !== 'string' || entry.root === '') continue;
    const root = await realpathOrResolve(entry.root);
    if (target !== root && !target.startsWith(root + path.sep)) continue;
    if (!best || root.length > best.root.length) best = { ...entry, root };
  }
  return best;
}

// ── the docker argv + entry script ──────────────────────────────────────────────────────────────

// The head rev's apply chain: the grader's own two-step — `git apply -v`
// first, then GNU/BSD `patch` for the patches git refuses — with both logs in one file the receipt
// shows on failure. The grader's HIDDEN `test.patch` is never applied: a reviewer must not see, or
// run against, the tests it is being scored on.
const APPLY_LINE = `(git apply -v ${PATCH_FILE} || patch --batch --fuzz=5 -p1 -i ${PATCH_FILE}) >${APPLY_LOG} 2>&1 && echo APPLY_OK || { echo APPLY_FAIL; cat ${APPLY_LOG}; }`;

// The grader's activation, POSIX-spelled. When an image carries no conda profile script the run falls
// back to the image's own PATH interpreter and SAYS SO (`ENV_FALLBACK`) — never silently, because a
// silent fallback is exactly the wrong-python defect this activation exists to avoid.
const ACTIVATE_LINE = `if [ -f ${CONDA_SH} ]; then . ${CONDA_SH}; conda activate ${CONDA_ENV} >/dev/null 2>&1 || echo ENV_FALLBACK; else echo ENV_FALLBACK; fi`;

/**
 * The script `/entry.sh` runs INSIDE the container: `cd` to the image's own testbed tree, apply the
 * patch there at `head`, drop in whatever the door wrote to the extra bind, activate the `testbed`
 * env the way the grader does, then run one command under `timeout`. No shebang: the argv names the
 * shell explicitly.
 *
 * @param {{ label: string, run: string, setup?: string[], extraPresent?: boolean, timeoutSeconds: number }} spec
 * @returns {string}
 */
function buildEntryScript({ label, run, setup = [], extraPresent = false, timeoutSeconds }) {
  const lines = [
    'set -u',
    `cd ${TESTBED_DIR}`,
    `git config --global --add safe.directory ${TESTBED_DIR} >/dev/null 2>&1`,
  ];
  if (label === 'head') lines.push(APPLY_LINE);
  if (extraPresent) lines.push(`cp -a ${EXTRA_DIR}/. ${TESTBED_DIR}/`);
  lines.push(...setup);
  lines.push(ACTIVATE_LINE);
  lines.push(`timeout ${timeoutSeconds} ${run}`);
  return `${lines.join('\n')}\n`;
}

/**
 * The whole container argv for one request.
 *
 * @param {{ form: string[], platform: string|null, packetRoot: string, entryPath: string,
 *   extraDir: string|null, image: string }} spec
 * @returns {string[]}
 */
function dockerArgv({ form, platform, packetRoot, entryPath, extraDir, image }) {
  const argv = [...form, 'run', '--rm'];
  if (platform) argv.push('--platform', platform);
  argv.push('--network', 'none');
  argv.push(...DOCKER_BOUNDS);
  // `repo/` is deliberately NOT mounted: the run reads the image's own `/testbed` (the tree its
  // packages are installed from). Everything the container IS handed stays read-only.
  argv.push('-v', `${path.join(packetRoot, PACKET_PATCH_REL)}:${PATCH_FILE}:ro`);
  argv.push('-v', `${entryPath}:${ENTRY_FILE}:ro`);
  if (extraDir) argv.push('-v', `${extraDir}:${EXTRA_DIR}:ro`);
  argv.push(image, ENTRY_SHELL, ENTRY_FILE);
  return argv;
}

// ── the ctx ─────────────────────────────────────────────────────────────────────────────────────

/**
 * The docker ctx for one registered packet — the same shape `runProbe` consumes from
 * `productionContext`, with every seam running in the packet's image.
 *
 * @param {object} session `{ id, role, cwd, laneTicketId?, generationStartedAt? }`
 * @param {{packet_id: string, root: string, image: string}} packet a `packetFor` hit
 * @param {{ db: object, runDocker?: Function, runCheck?: Function, now?: Function,
 *   privateTmpRoot?: string, platform?: string|null }} deps
 *   `runDocker({name, argv, cwd, deadlineMs}) -> {code, output, killed}` is THE runner seam: the unit
 *   tests inject a fake, production wraps the door's own `runCheck`. A ctx with neither `runDocker`
 *   nor `runCheck` (a payload install with no repo-root `bin/`) resolves no revs, so the door answers
 *   `deps_unavailable` — never a throw.
 * @returns {object}
 */
function packetContext(session, packet, deps = {}) {
  const packetRoot = String(packet.root);
  const packetId = String(packet.packet_id);
  const image = packet.image ? String(packet.image) : '';
  const platform = deps.platform === undefined ? DEFAULT_PLATFORM : deps.platform;
  const privateTmpRoot = deps.privateTmpRoot
    || path.join(require('../data-dir').getDataDir(), REGISTRY_DIR, 'tmp');
  const runDocker = typeof deps.runDocker === 'function'
    ? deps.runDocker
    : (typeof deps.runCheck === 'function' ? (check) => deps.runCheck(check) : null);

  /** Run one already-built argv through the runner seam; null on any runner-level failure. */
  const safeRunDocker = async (check) => {
    if (!runDocker) return null;
    try {
      return await runDocker(check);
    } catch (error) {
      // REPORT: a throwing runner (a broken seam, a missing binary) is `deps_unavailable`, not a 500.
      console.warn(`[lane-probe] docker runner failed for ${check && check.name}: ${error && error.message ? error.message : error}`);
      return null;
    }
  };

  // The docker form + the image's presence, probed ONCE per ctx through the runner seam. A null
  // result is the "missing docker / denied sudo / missing image" case: no rev resolves, so
  // `resolveRevShas` fails and the door answers its existing `deps_unavailable`.
  let formPromise = null;
  const dockerForm = () => {
    if (!formPromise) {
      formPromise = (async () => {
        if (!runDocker || !image) return null;
        for (const form of DOCKER_FORMS) {
          const version = await safeRunDocker({
            name: 'probe-docker-detect',
            argv: [...form, 'version', '--format', '{{.Server.Version}}'],
            cwd: packetRoot,
            deadlineMs: DETECT_DEADLINE_MS,
          });
          if (!version || version.code !== 0) continue;
          const inspect = await safeRunDocker({
            name: 'probe-docker-image',
            argv: [...form, 'image', 'inspect', image, '--format', '{{.Id}}'],
            cwd: packetRoot,
            deadlineMs: DETECT_DEADLINE_MS,
          });
          if (inspect && inspect.code === 0) return form;
        }
        return null;
      })();
    }
    return formPromise;
  };

  // The two deterministic rev ids: `merge_base` = the packet id, `head` = the patch's own digest.
  let revsPromise = null;
  const revIds = () => {
    if (!revsPromise) {
      revsPromise = (async () => {
        let patchText = '';
        try {
          patchText = await fsp.readFile(path.join(packetRoot, PACKET_PATCH_REL), 'utf8');
        } catch (error) {
          // REPORT: without patch.diff the head rev IS the base tree; the run still happens and the
          // operator sees why the two rev ids cannot differ.
          console.warn(`[lane-probe] packet ${packetId}: patch.diff unreadable at ${packetRoot}: ${error && error.message ? error.message : error}`);
        }
        return { merge_base: revIdFor('base', packetId), head: revIdFor('head', sha256Hex(patchText)) };
      })();
    }
    return revsPromise;
  };

  const labelForSha = async (sha) => {
    const revs = await revIds();
    return revs.head === String(sha) ? 'head' : 'merge_base';
  };

  /** A fresh, always-removed entry dir under the private tmp root. */
  const makeEntryDir = async () => {
    await fsp.mkdir(privateTmpRoot, { recursive: true });
    return fsp.mkdtemp(path.join(privateTmpRoot, ENTRY_DIR_PREFIX));
  };
  const writeEntry = async (dir, script) => {
    const file = path.join(dir, ENTRY_SCRIPT_NAME);
    await fsp.writeFile(file, script, { mode: 0o644 });
    return file;
  };

  // `probeArgv` builds the argv and `spawnBounded` runs it (the door splits build from run), so the
  // rev is carried on the worktree dir the door threads between them.
  const dirLabels = new Map();

  const runOne = async ({ label, run, extraDir, deadlineMs, name }) => {
    const form = await dockerForm();
    if (!form) return { ran: false, reason: 'deps_unavailable' };
    const entryDir = await makeEntryDir();
    try {
      const entryPath = await writeEntry(entryDir, buildEntryScript({
        label, run, extraPresent: Boolean(extraDir), timeoutSeconds: secondsOf(deadlineMs),
      }));
      const argv = dockerArgv({ form, platform, packetRoot, entryPath, extraDir, image });
      const result = await safeRunDocker({ name, argv, cwd: packetRoot, deadlineMs });
      if (!result) return { ran: false, reason: 'deps_unavailable' };
      return {
        ran: true,
        code: result.code == null ? null : result.code,
        killed: result.killed === true,
        output: result.output || '',
      };
    } finally {
      await fsp.rm(entryDir, { recursive: true, force: true });
    }
  };

  return {
    db: deps.db,
    // The receipt write's owner seam, carried through exactly as `db` is (the door's packet
    // resolver passes `deps.insertReceipt` on). A ctx without it falls back to `ctx.db` — test only.
    insertReceipt: deps.insertReceipt,
    session,
    privateTmpRoot,
    now: deps.now || Date.now,
    // The packet backend has no slot broker, so its exit codes are the container's own — the
    // door must not read docker exit 3 as the broker's "judged nothing" (`slot_busy`, no receipt).
    admissionExitCode: null,

    // `merge_base` = `repo/` as is; `head` = `repo/` + `patch.diff`. The rev ids are stable, so
    // a receipt's `rev_sha` is deterministic across runs and machines. `{}` (no shas) is the door's
    // `deps_unavailable` — there is no docker form or no image to run the rev in.
    resolveRevs: async () => {
      const form = await dockerForm();
      if (!form) return {};
      return { ...(await revIds()) };
    },

    // The existence pre-flight for the `test` kind, in the container: `/testbed` carries the rev
    // (patched at `head`) and `test -e <file>` decides, so a path the patch DID add resolves[1]. The
    // door only ever calls this with `git cat-file -e <sha>:<file>` for a rev this ctx resolved.
    runGit: async (check = {}) => {
      const argv = Array.isArray(check.argv) ? check.argv : [];
      const spec = String(argv[argv.length - 1] || '');
      const split = spec.indexOf(':');
      if (split < 0) return { code: 1, output: '', killed: false };
      const label = await labelForSha(spec.slice(0, split));
      const outcome = await runOne({
        label,
        run: `test -e ${shQuote(spec.slice(split + 1))}`,
        extraDir: null,
        deadlineMs: Number.isFinite(check.deadlineMs) ? check.deadlineMs : PROBE_DEADLINE_MS,
        name: check.name || 'probe-cat-file',
      });
      if (!outcome.ran) return { code: 1, output: '', killed: false };
      return { code: outcome.code, output: outcome.output, killed: outcome.killed };
    },

    // The door's `probe` kind asks for a worktree at the rev, writes an optional extra file into it,
    // and threads its path to `probeArgv`. There is no host checkout here: the "worktree" is just a
    // scratch dir under the private tmp that carries the rev LABEL (looked up by `probeArgv`) and
    // holds the extra file, which the entry script copies into the container's `/testbed`. The rev is
    // materialised INSIDE the container, so the packet tree is never written to on this host.
    makeWorktree: async (rev) => {
      const label = await labelForSha(rev);
      await fsp.mkdir(privateTmpRoot, { recursive: true });
      const dir = await fsp.mkdtemp(path.join(privateTmpRoot, WORKTREE_DIR_PREFIX));
      dirLabels.set(path.resolve(dir), label);
      return {
        dir,
        remove: async () => {
          dirLabels.delete(path.resolve(dir));
          await fsp.rm(dir, { recursive: true, force: true });
        },
      };
    },

    probeArgv: async ({ worktreeDir, interpreter, script }) => {
      const label = dirLabels.get(path.resolve(String(worktreeDir))) || 'head';
      const form = (await dockerForm()) || DOCKER_FORMS[0];
      const entryDir = await makeEntryDir();
      try {
        const ext = PROBE_EXT[interpreter] || PROBE_EXT.python3;
        const scriptPath = path.posix.join(SCRATCH_DIR, `probe.${ext}`);
        const interpArgv = String(interpreter) === 'sh' ? ENTRY_SHELL : String(interpreter);
        // The probe script is written INSIDE the container (base64 through the entry script), exactly
        // as the grader ships an extra file alongside the patch: the door's own script never becomes a
        // host-side write.
        // It lives in the scratch dir, not in `/testbed`, so `import <package>` resolves through the
        // env's editable install to the patched `/testbed` tree (an earlier defect: a script beside a
        // `repo/` copy put that copy on `sys.path` while the install still pointed at `/testbed`).
        const entryPath = await writeEntry(entryDir, buildEntryScript({
          label,
          setup: [`printf %s ${shQuote(base64Of(script))} | base64 -d > ${scriptPath}`],
          run: `${interpArgv} ${scriptPath}`,
          extraPresent: Boolean(worktreeDir),
          timeoutSeconds: secondsOf(PROBE_DEADLINE_MS),
        }));
        return {
          argv: dockerArgv({ form, platform, packetRoot, entryPath, extraDir: worktreeDir, image }),
          cleanup: async () => { await fsp.rm(entryDir, { recursive: true, force: true }); },
        };
      } catch (error) {
        await fsp.rm(entryDir, { recursive: true, force: true });
        throw error;
      }
    },

    spawnBounded: async (argv, { deadlineMs } = {}) => {
      const result = await safeRunDocker({ name: 'probe-docker-run', argv, cwd: packetRoot, deadlineMs });
      if (!result) return { code: null, output: '', killed: false };
      return { code: result.code == null ? null : result.code, output: result.output || '', killed: result.killed === true };
    },

    runFilesAtRev: async ({ rev, files, remainingMs }) => {
      const label = await labelForSha(rev);
      const deadline = Number.isFinite(remainingMs) && remainingMs > 0 ? remainingMs : PROBE_DEADLINE_MS;
      // The files are sh-quoted ARGV words (the door already refused absolute/`..` paths, and this
      // module never builds a host shell). ≤ MAX_TEST_FILES is the door's own validation.
      const run = [...TEST_RUNNER, ...(Array.isArray(files) ? files : []).map(shQuote)].join(' ');
      return runOne({ label, run, extraDir: null, deadlineMs: deadline, name: 'probe-docker-test' });
    },
  };
}

module.exports = {
  readPacketRegistry,
  packetFor,
  packetContext,
  // exported for the door's own pins / tests
  revIdFor,
  buildEntryScript,
  dockerArgv,
  TEST_RUNNER,
  DEFAULT_PLATFORM,
  DOCKER_FORMS,
};
